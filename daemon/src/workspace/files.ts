// `fs.list` and `fs.read`: the workspace folder as the app browses it. Read-only. A path is relative to the
// workspace folder and must stay inside it after symlinks resolve; `.git` folders are never listed or read.

import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { FsChunk, FsDir, FsEntry, HostDir, HostFsEntry, Repo, Workspace } from "../contract/index.ts";
import type { Clock } from "../core/interfaces.ts";
import type { Store } from "../store/index.ts";
import { git as realGit, hasRemote, isRepo, originSlug } from "../github/git.ts";

/** Bytes per `fs.read` reply. The app asks again from `next_offset` for the rest. */
export const FS_CHUNK = 1024 * 1024;
/** Entries per folder; a bigger folder is cut (names sorted, folders first). */
export const FS_LIST_MAX = 2000;

/** `fs.read` never returns a `.env`: its values are read through `env.reveal`. */
export const ENV_FILE_REFUSAL = "env_file: Open it in Environment";

export type GitFn = (cwd: string, ...args: string[]) => Promise<string>;

type GitState = NonNullable<FsEntry["git"]>;

/** `git status --porcelain=v2 -z` to a map of repo-relative path to state. */
export function parseStatusZ(text: string): Map<string, GitState> {
  const out = new Map<string, GitState>();
  const parts = text.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] ?? "";
    if (p.startsWith("? ")) out.set(p.slice(2), "untracked");
    else if (p.startsWith("u ")) out.set(p.split(" ").slice(10).join(" "), "conflicted");
    else if (p.startsWith("1 ")) {
      const xy = p.split(" ")[1] ?? "..";
      out.set(p.split(" ").slice(8).join(" "), xy.includes("A") ? "added" : xy.includes("D") ? "deleted" : "modified");
    } else if (p.startsWith("2 ")) {
      out.set(p.split(" ").slice(9).join(" "), "renamed");
      i++; // the original path follows
    }
  }
  return out;
}

export class FileReader {
  constructor(private readonly deps: { store: Store; clock: Clock; git?: GitFn; userHome?: string }) {}

  private get git(): GitFn { return this.deps.git ?? realGit; }

  /** Lists directories on the Mac for attaching an existing folder (`fs.browse`). */
  async browse(inputPath?: string): Promise<HostDir> {
    const home = resolve(this.deps.userHome ?? homedir());
    const raw = inputPath?.trim();
    const target = !raw || raw === "~"
      ? home
      : raw.startsWith("~/")
        ? resolve(join(home, raw.slice(2)))
        : resolve(raw);
    const abs = await realpath(target).catch(() => { throw new Error(`folder not found: ${target}`); });
    const dirents = (await readdir(abs, { withFileTypes: true }))
      .filter((d) => d.isDirectory() && !d.name.startsWith("."));
    const entries: HostFsEntry[] = [];
    for (const d of dirents) {
      const p = join(abs, d.name);
      const repo = isRepo(p);
      const slug = repo ? (await originSlug(p).catch(() => null)) ?? undefined : undefined;
      const remote = repo ? await hasRemote(p).catch(() => false) : undefined;
      entries.push({
        name: d.name,
        path: p,
        is_repo: repo,
        ...(slug ? { repo_slug: slug } : {}),
        ...(remote !== undefined ? { has_remote: remote } : {}),
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const parent = dirname(abs);
    return {
      path: abs,
      ...(parent !== abs ? { parent } : {}),
      entries: entries.slice(0, FS_LIST_MAX),
      read_at: this.deps.clock.now().toISOString(),
    };
  }

  private workspace(id: string): Workspace {
    const ws = this.deps.store.get<Workspace>("workspaces", id);
    if (!ws) throw new Error(`unknown workspace: ${id}`);
    return ws;
  }

  /** The absolute path for `rel`, refused when it leaves the workspace folder or enters a `.git` folder. */
  private async resolve(ws: Workspace, rel: string): Promise<{ root: string; abs: string }> {
    if (isAbsolute(rel) || rel.split(/[\\/]/).some((s) => s === ".." || s === ".git")) throw new Error(`path not allowed: ${rel}`);
    const root = await realpath(ws.folder);
    const abs = await realpath(join(root, rel)).catch(() => { throw new Error(`no such file: ${rel}`); });
    if (abs !== root && !abs.startsWith(root + sep)) throw new Error(`path not allowed: ${rel}`);
    return { root, abs };
  }

  /** The workspace's repos with their real paths (the folder may sit behind a symlink such as /tmp). */
  private async repos(ws: Workspace): Promise<{ repo: Repo; path: string }[]> {
    return Promise.all(ws.repos.map(async (repo) => ({ repo, path: await realpath(repo.path).catch(() => repo.path) })));
  }

  async list(a: { workspace: string; path: string; hidden?: boolean }): Promise<FsDir> {
    const ws = this.workspace(a.workspace);
    const { root, abs } = await this.resolve(ws, a.path);
    const repos = await this.repos(ws);
    const repo = repos.find((r) => abs === r.path || abs.startsWith(r.path + sep));
    let changes = new Map<string, GitState>();
    if (repo) changes = parseStatusZ(await this.git(repo.path, "status", "--porcelain=v2", "-z", "--untracked-files=all", "--", relative(repo.path, abs) || ".").catch(() => ""));
    const repoRel = (p: string) => (repo ? relative(repo.path, p) : "");

    const dirents = (await readdir(abs, { withFileTypes: true }))
      .filter((d) => d.name !== ".git" && d.name !== ".DS_Store" && (a.hidden || !d.name.startsWith(".")));
    const entries: FsEntry[] = [];
    for (const d of dirents) {
      const p = join(abs, d.name);
      const st = await stat(p).catch(() => undefined);
      const kind: FsEntry["kind"] = d.isSymbolicLink() ? "link" : st?.isDirectory() ? "dir" : "file";
      const e: FsEntry = { name: d.name, kind, modified: (st?.mtime ?? new Date(0)).toISOString() };
      if (kind !== "dir" && st) e.size = st.size;
      const r = repos.find((x) => x.path === p);
      if (r) {
        e.repo = r.repo.id;
        // A repo's own folder shows dirty when anything in it changed.
        if (!repo && (await this.git(r.path, "status", "--porcelain=v2", "-z").catch(() => "")).length > 0) e.git = "modified";
      }
      if (repo) {
        const rel = repoRel(p);
        const own = changes.get(rel) ?? changes.get(rel + "/");
        if (own) e.git = own;
        else if (st?.isDirectory()) for (const k of changes.keys()) if (k.startsWith(rel + "/")) { e.git = "modified"; break; }
      }
      entries.push(e);
    }
    entries.sort((x, y) => (x.kind === "dir") === (y.kind === "dir") ? x.name.localeCompare(y.name, undefined, { numeric: true, sensitivity: "base" }) : x.kind === "dir" ? -1 : 1);
    return {
      workspace: ws.id, path: relative(root, abs), entries: entries.slice(0, FS_LIST_MAX),
      ...(repo ? { repo: repo.repo.id } : {}), read_at: this.deps.clock.now().toISOString(),
    };
  }

  async read(a: { workspace: string; path: string; offset?: number }): Promise<FsChunk> {
    const ws = this.workspace(a.workspace);
    if (basename(a.path) === ".env") throw new Error(ENV_FILE_REFUSAL);
    const { root, abs } = await this.resolve(ws, a.path);
    if (basename(abs) === ".env") throw new Error(ENV_FILE_REFUSAL);
    const st = await stat(abs);
    if (!st.isFile()) throw new Error(`not a file: ${a.path}`);
    const offset = Math.max(0, Math.floor(a.offset ?? 0));
    const len = Math.max(0, Math.min(FS_CHUNK, st.size - offset));
    const buf = Buffer.alloc(len);
    const fh = await open(abs, "r");
    try { await fh.read(buf, 0, len, offset); } finally { await fh.close(); }
    const end = offset + len;
    return {
      workspace: ws.id, path: relative(root, abs), size: st.size, modified: st.mtime.toISOString(), offset,
      data: buf.toString("base64"), ...(end < st.size ? { next_offset: end } : {}),
    };
  }
}
