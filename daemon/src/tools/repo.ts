// Repo read tools: Read, Glob, Grep. Scoped to the workspace's repos; no writes, no process spawn.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import type { LeadTool, ToolContext } from "../core/index.ts";
import { scopedPath } from "./scope.ts";
import { asObj, clip, firstLine, guarded, InputError, int, ok, pickRepo, reqStr, str, workspaceOf } from "./util.ts";

const MAX_READ_BYTES = 1_000_000;
const DEFAULT_LINES = 2000;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "dist", "build", ".next", "DerivedData", "__pycache__"]);
const MAX_WALK_FILES = 20_000;

/** `*`, `**`, `?` globs to a RegExp over `/` separated relative paths. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function* walk(root: string): Generator<string> {
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? 1 : -1));
    for (const e of entries) {
      // Symlinks are skipped: a walk never follows a link out of the repo.
      if (e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(full);
      } else if (e.isFile()) {
        if (++seen > MAX_WALK_FILES) return;
        yield full;
      }
    }
  }
}

function isBinary(buf: Buffer): boolean {
  return buf.subarray(0, 4096).includes(0);
}

function base(ctx: ToolContext, repoName: string | undefined): { repos: ReturnType<typeof workspaceOf>["repos"]; cwd: string } {
  const ws = workspaceOf(ctx);
  return { repos: ws.repos, cwd: pickRepo(ws, repoName).path };
}

export const readTool: LeadTool = {
  name: "Read",
  description: "Read a text file from a workspace repo. Path is relative to the repo or absolute inside a repo. Returns numbered lines.",
  effect: "readOnly",
  schema: {
    type: "object",
    properties: {
      path: { type: "string" },
      repo: { type: "string", description: "Repo id or name. Needed only when the workspace has several repos." },
      offset: { type: "integer", description: "First line, 1-based." },
      limit: { type: "integer", description: `Lines to return (default ${DEFAULT_LINES}).` },
    },
    required: ["path"],
  },
  run: (input, ctx) =>
    guarded(async () => {
      const o = asObj(input);
      const { repos, cwd } = base(ctx, str(o, "repo", { optional: true }));
      const file = scopedPath(repos, cwd, reqStr(o, "path"));
      const st = statSync(file);
      if (!st.isFile()) throw new InputError("not a file (use Glob to list a folder)");
      if (st.size > MAX_READ_BYTES * 5) throw new InputError(`file too large: ${st.size} bytes`);
      const buf = readFileSync(file);
      if (isBinary(buf)) throw new InputError("binary file");
      const lines = buf.toString("utf8").split("\n");
      const offset = int(o, "offset", { optional: true, min: 1 }) ?? 1;
      const limit = int(o, "limit", { optional: true, min: 1 }) ?? DEFAULT_LINES;
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      const text = slice.map((l, i) => `${String(offset + i).padStart(5)}\t${l}`).join("\n");
      return ok(`Read ${relative(cwd, file)} (${slice.length} lines)`, clip(text, MAX_READ_BYTES));
    }),
};

export const globTool: LeadTool = {
  name: "Glob",
  description: "List files in a workspace repo matching a glob such as `src/**/*.ts`. Skips .git, node_modules and build folders.",
  effect: "readOnly",
  schema: {
    type: "object",
    properties: {
      pattern: { type: "string" },
      path: { type: "string", description: "Folder to search, default the repo root." },
      repo: { type: "string" },
    },
    required: ["pattern"],
  },
  run: (input, ctx) =>
    guarded(async () => {
      const o = asObj(input);
      const { repos, cwd } = base(ctx, str(o, "repo", { optional: true }));
      const root = scopedPath(repos, cwd, str(o, "path", { optional: true }) ?? ".");
      if (!statSync(root).isDirectory()) throw new InputError("path is not a folder");
      const pattern = reqStr(o, "pattern", 500);
      const re = globToRegExp(pattern.replace(/^\.\//, ""));
      const hits: string[] = [];
      for (const f of walk(root)) {
        const rel = relative(root, f).split("\\").join("/");
        if (re.test(rel)) hits.push(rel);
        if (hits.length >= 1000) break;
      }
      hits.sort();
      return ok(`Glob ${pattern}: ${hits.length} files`, hits.join("\n") || "(no matches)");
    }),
};

export const grepTool: LeadTool = {
  name: "Grep",
  description: "Search file contents in a workspace repo with a regular expression. Returns `path:line:text`.",
  effect: "readOnly",
  schema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "JavaScript regular expression." },
      path: { type: "string", description: "File or folder, default the repo root." },
      glob: { type: "string", description: "Only files matching this glob, such as `**/*.ts`." },
      ignore_case: { type: "boolean" },
      repo: { type: "string" },
      max_results: { type: "integer" },
    },
    required: ["pattern"],
  },
  run: (input, ctx) =>
    guarded(async () => {
      const o = asObj(input);
      const { repos, cwd } = base(ctx, str(o, "repo", { optional: true }));
      const target = scopedPath(repos, cwd, str(o, "path", { optional: true }) ?? ".");
      const pattern = reqStr(o, "pattern", 500);
      let re: RegExp;
      try {
        re = new RegExp(pattern, o.ignore_case === true ? "i" : "");
      } catch (e) {
        throw new InputError(`bad regex: ${(e as Error).message}`);
      }
      const globStr = str(o, "glob", { optional: true, max: 500 });
      const globRe = globStr ? globToRegExp(globStr) : undefined;
      const max = int(o, "max_results", { optional: true, min: 1, max: 1000 }) ?? 200;
      const st = statSync(target);
      const root = st.isDirectory() ? target : join(target, "..");
      const files = st.isDirectory() ? walk(target) : [target][Symbol.iterator]();
      const out: string[] = [];
      let scanned = 0;
      for (const f of files) {
        const rel = relative(root, f).split("\\").join("/");
        if (globRe && !globRe.test(rel)) continue;
        let size = 0;
        try {
          size = statSync(f).size;
        } catch {
          continue;
        }
        if (size > MAX_READ_BYTES) continue;
        const buf = readFileSync(f);
        if (isBinary(buf)) continue;
        scanned++;
        const lines = buf.toString("utf8").split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (re.test(lines[i] as string)) {
            out.push(`${relative(cwd, f)}:${i + 1}:${firstLine(lines[i] as string, 300)}`);
            if (out.length >= max) break;
          }
        }
        if (out.length >= max) break;
      }
      return ok(`Grep ${pattern}: ${out.length} matches in ${scanned} files`, out.join("\n") || "(no matches)");
    }),
};

