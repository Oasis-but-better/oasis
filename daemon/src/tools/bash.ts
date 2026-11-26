// Read-only `Bash`: the command line is parsed into argv by us and run without a shell.
// Pipes, redirects, subshells, expansions and chaining are refused at parse time. Each allowed
// program has its own flag rules, and every path argument must resolve inside a workspace repo.

import { execFile } from "node:child_process";

import type { Repo } from "../contract/index.ts";
import type { LeadTool } from "../core/index.ts";
import { homedir } from "node:os";
import { scopedPath } from "./scope.ts";
import { asObj, clip, guarded, InputError, ok, pickRepo, reqStr, str, workspaceOf, fail } from "./util.ts";

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** Runs argv with no shell. Injectable so tests never spawn. */
export type ArgvRunner = (argv: string[], opts: { cwd: string; env: Record<string, string>; timeoutMs: number }) => Promise<RunResult>;

export const execArgv: ArgvRunner = (argv, opts) =>
  new Promise((resolve) => {
    const [bin, ...args] = argv as [string, ...string[]];
    execFile(bin, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, maxBuffer: 4_000_000, encoding: "utf8" }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ stdout: String(stdout ?? ""), stderr: err && !stderr ? err.message : String(stderr ?? ""), code });
    });
  });

const FORBIDDEN_UNQUOTED = new Set(["|", "&", ";", "<", ">", "(", ")", "$", "`", "\\", "!", "*", "?", "[", "]", "{", "}", "#", "\n", "\r", "\0"]);
const FORBIDDEN_DOUBLE = new Set(["$", "`", "\\", "\n", "\r", "\0"]);

/** Split a command line into argv. Throws InputError on anything a shell would interpret. */
export function parseCommand(line: string): string[] {
  // The one home path allowed: the Oasis skills package (daemon/playbooks.md). Expanded here, since the lead's own
  // Bash runs argv without a shell; a vendor's shell expands it to the same place.
  const home = process.env.OASIS_USER_HOME ?? homedir();
  if (!home.includes("'")) line = line.replace(/(^|[ \t])~\/\.oasis\/skills(?=[\/ \t]|$)/g, `$1'${home}/.oasis/skills'`);
  const argv: string[] = [];
  let cur = "";
  let has = false;
  let quote: "'" | '"' | null = null;
  for (const c of line) {
    if (quote === "'") {
      if (c === "'") quote = null;
      else if (c === "\n" || c === "\r" || c === "\0") throw new InputError("newline in command");
      else cur += c;
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (FORBIDDEN_DOUBLE.has(c)) throw new InputError(`"${c === "\n" ? "\\n" : c}" is not allowed in a command`);
      else cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === " " || c === "\t") {
      if (has || cur) argv.push(cur);
      cur = "";
      has = false;
    } else if (c === "~" && !has && !cur) {
      throw new InputError('"~" at the start of a word is not allowed (home expansion)');
    } else if (FORBIDDEN_UNQUOTED.has(c)) {
      throw new InputError(`"${c === "\n" ? "\\n" : c}" is not allowed in a command: no pipes, redirects, subshells, expansions or chaining`);
    } else {
      cur += c;
      has = true;
    }
  }
  if (quote) throw new InputError("unterminated quote");
  if (has || cur) argv.push(cur);
  return argv;
}

interface Scope {
  repos: Repo[];
  cwd: string;
}

type Check = (args: string[], s: Scope) => string[];

function deny(msg: string): never {
  throw new InputError(msg);
}

/** Split args at `--`: flags before it, positionals after. */
function isFlag(a: string): boolean {
  return a.startsWith("-") && a !== "-";
}

function scopedArgs(paths: string[], s: Scope): void {
  for (const p of paths) scopedPath(s.repos, s.cwd, p);
}

// ---- git ----
const GIT_SUBS = new Set(["log", "diff", "show", "status", "branch"]);
const GIT_DENY_PREFIX = ["--output", "--ext-diff", "--exec", "--upload-pack", "--receive-pack", "--no-index", "--open-files-in-pager", "--git-dir", "--work-tree", "--config", "--super-prefix"];
const BRANCH_OK_FLAGS = new Set(["-a", "-r", "-v", "-vv", "--all", "--remotes", "--list", "-l", "--show-current", "--verbose", "--no-color", "--color", "--column", "--no-column"]);
const BRANCH_VALUE_FLAGS = ["--merged", "--no-merged", "--contains", "--no-contains", "--sort", "--format", "--points-at"];

const WORKTREE_OK_FLAGS = new Set(["--porcelain", "-v", "--verbose", "-z"]);

const gitCheck: Check = (all, s) => {
  // `git -C <path>` runs in another repo of the workspace: the path is checked like any other.
  let at: string[] = [];
  let args = all;
  if (args[0] === "-C") {
    const dir = args[1];
    if (dir === undefined) return deny("git -C needs a path");
    at = ["-C", scopedPath(s.repos, s.cwd, dir)];
    args = args.slice(2);
  }
  const sub = args[0];
  if (sub === undefined) return deny("git needs a subcommand");
  if (sub === "worktree") {
    if (args[1] !== "list") return deny("git worktree: only list is allowed");
    for (const a of args.slice(2)) if (!WORKTREE_OK_FLAGS.has(a)) deny(`git worktree list flag not allowed: ${a}`);
    return ["git", ...at, "-c", "core.fsmonitor=false", "--no-pager", "worktree", "list", ...args.slice(2)];
  }
  if (isFlag(sub)) return deny("git global options are not allowed (-c, -C, --git-dir and the rest)");
  if (!GIT_SUBS.has(sub)) return deny(`git ${sub} is not allowed (allowed: ${[...GIT_SUBS].join(", ")})`);
  const rest = args.slice(1);
  for (const a of rest) {
    if (a === "--") break;
    if (GIT_DENY_PREFIX.some((p) => a === p || a.startsWith(`${p}=`))) deny(`git flag not allowed: ${a}`);
    // `-O<pager>` and `-c` style glued options.
    if (/^-O/.test(a)) deny(`git flag not allowed: ${a}`);
  }
  if (sub === "branch") {
    let listing = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i] as string;
      if (a === "--list" || a === "-l") listing = true;
    }
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i] as string;
      if (isFlag(a)) {
        const name = a.split("=")[0] as string;
        if (BRANCH_OK_FLAGS.has(a)) continue;
        if (BRANCH_VALUE_FLAGS.includes(name)) {
          if (!a.includes("=") && i + 1 < rest.length && !isFlag(rest[i + 1] as string)) i++;
          continue;
        }
        deny(`git branch flag not allowed: ${a} (listing only)`);
      } else if (!listing) {
        deny("git branch with a name would create a branch; use --list to filter");
      }
    }
  }
  // Fixed prefix: no pager, no fsmonitor hook from repo config, no external diff program.
  const pre = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "core.hooksPath=/dev/null", "--no-pager"];
  const extra = sub === "diff" || sub === "show" || sub === "log" ? ["--no-ext-diff"] : [];
  return ["git", ...at, ...pre, sub, ...extra, ...rest];
};

// ---- gh ----
const GH_OK = new Map<string, Set<string>>([
  ["pr", new Set(["view", "diff", "list", "checks", "status"])],
]);
const GH_DENY = ["--web", "-w", "--edit", "-e"];

const ghCheck: Check = (args) => {
  const [group, sub, ...rest] = args;
  if (!group || !sub) return deny("gh needs: pr view|diff|list|checks|status");
  const allowed = GH_OK.get(group);
  if (!allowed || !allowed.has(sub)) deny(`gh ${group} ${sub} is not allowed (allowed: gh pr ${[...(GH_OK.get("pr") as Set<string>)].join("|")})`);
  for (const a of rest) {
    if (GH_DENY.includes(a) || a.startsWith("--web=")) deny(`gh flag not allowed: ${a}`);
  }
  return ["gh", group, sub, ...rest];
};

// ---- ls, cat, wc, head, tail ----
function simplePaths(bin: string, flagRe: RegExp): Check {
  return (args, s) => {
    const flags: string[] = [];
    const paths: string[] = [];
    let dashdash = false;
    for (const a of args) {
      if (!dashdash && a === "--") dashdash = true;
      else if (!dashdash && isFlag(a)) {
        if (!flagRe.test(a)) deny(`${bin} flag not allowed: ${a}`);
        flags.push(a);
      } else paths.push(a);
    }
    if (bin === "ls" && paths.length === 0) paths.push(".");
    if ((bin === "cat" || bin === "wc") && paths.length === 0) deny(`${bin} needs a file (stdin is not available)`);
    scopedArgs(paths, s);
    // `--` keeps a path that starts with a dash a path.
    return [bin, ...flags, "--", ...paths];
  };
}

// head/tail also take a count: `-n 20`, `-20`, `-c 100`.
const headTail = (bin: string): Check => (args, s) => {
  const flags: string[] = [];
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "-n" || a === "-c") {
      const v = args[i + 1];
      if (v === undefined || !/^\d+$/.test(v)) deny(`${bin} ${a} needs a number`);
      flags.push(a, v as string);
      i++;
    } else if (/^-[nc]?\d+$/.test(a) || /^--(lines|bytes)=\d+$/.test(a) || a === "-q" || a === "-v") flags.push(a);
    else if (a === "-f" || a === "-F" || a === "--follow") deny(`${bin} flag not allowed: ${a}`);
    else if (isFlag(a) && a !== "--") deny(`${bin} flag not allowed: ${a}`);
    else if (a !== "--") paths.push(a);
  }
  if (paths.length === 0) deny(`${bin} needs a file (stdin is not available)`);
  scopedArgs(paths, s);
  return [bin, ...flags, "--", ...paths];
};

// ---- rg ----
const RG_DENY = ["--type-list", "--pre", "--pre-glob", "--hostname-bin", "--search-zip", "-z", "--follow", "-L", "--config-path", "--ignore-file", "--file", "-f", "--type-add", "--generate"];
const RG_VALUE = new Set([
  "-e", "-g", "-t", "-T", "-m", "-A", "-B", "-C", "-M", "-j", "-d", "-r", "--glob", "--iglob", "--type", "--type-not",
  "--max-count", "--after-context", "--before-context", "--context", "--max-depth", "--regexp", "--max-columns",
  "--sort", "--sortr", "--threads", "--replace", "--max-filesize", "--encoding", "-E", "--colors", "--context-separator",
]);

const rgCheck: Check = (args, s) => {
  const out: string[] = [];
  const positional: string[] = [];
  let havePattern = false;
  let filesMode = false;
  let dashdash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (!dashdash && a === "--files") filesMode = true;
    if (!dashdash && a === "--") {
      dashdash = true;
      continue;
    }
    if (!dashdash && isFlag(a)) {
      const name = a.split("=")[0] as string;
      if (RG_DENY.includes(name) || /^-[A-Za-z]*[zLf][A-Za-z]*$/.test(a)) deny(`rg flag not allowed: ${a}`);
      out.push(a);
      if (name === "-e" || name === "--regexp") havePattern = true;
      if (RG_VALUE.has(a)) {
        const v = args[++i];
        if (v === undefined) deny(`rg ${a} needs a value`);
        out.push(v as string);
      }
    } else positional.push(a);
  }
  // `--files` lists files: every positional is a path, there is no pattern.
  if (!filesMode && !havePattern && positional.length === 0) deny("rg needs a pattern");
  const paths = filesMode || havePattern ? positional : positional.slice(1);
  scopedArgs(paths, s);
  return ["rg", "--no-config", "--no-follow", ...out, "--", ...positional];
};

// ---- echo: labels between chained commands; prints its words, reads nothing ----
const echoCheck: Check = (args) => ["echo", ...args];

const PROGRAMS: Record<string, Check> = {
  git: gitCheck,
  echo: echoCheck,
  gh: ghCheck,
  ls: simplePaths("ls", /^-[A-GI-KM-QS-Za-z1]+$/),  // no -L, -H, -R: they follow links or recurse
  cat: simplePaths("cat", /^-[nbsAET]+$/),
  wc: simplePaths("wc", /^-[lwcmL]+$/),
  head: headTail("head"),
  tail: headTail("tail"),
  rg: rgCheck,
};

/** Validate a command line. Returns the argv to run, or throws InputError. */
export function checkCommand(line: string, s: Scope): string[] {
  if (line.trim() === "") throw new InputError("command is empty");
  if (line.length > 4000) throw new InputError("command is too long");
  const argv = parseCommand(line);
  const [bin, ...args] = argv;
  if (!bin) throw new InputError("command is empty");
  if (bin.includes("/")) throw new InputError("use the program name, not a path");
  const check = PROGRAMS[bin];
  if (!check) throw new InputError(`${bin} is not allowed (allowed: ${Object.keys(PROGRAMS).join(", ")})`);
  return check(args, s);
}

/**
 * Split a command line at `&&` and `;` outside quotes. Only for a vendor's own shell (the vendor lead): Oasis's
 * `Bash` runs one argv without a shell and never chains. Every other shell character is still refused per part.
 */
export function splitChain(line: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote) {
      if (c === quote) quote = null;
      cur += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === "&" && line[i + 1] === "&") {
      parts.push(cur);
      cur = "";
      i++;
    } else if (c === ";") {
      parts.push(cur);
      cur = "";
    } else cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim());
}

/** Validate a chain of read-only commands (`a && b; c`) as each part on its own. Throws InputError naming the part. */
export function checkChain(line: string, s: Scope): void {
  if (line.length > 4000) throw new InputError("command is too long");
  const parts = splitChain(line);
  if (parts.some((p) => p === "")) throw new InputError("empty command in the chain");
  for (const p of parts) {
    try {
      checkCommand(p, s);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new InputError(parts.length > 1 ? `${why} (in: ${p.length > 80 ? `${p.slice(0, 80)}…` : p})` : why);
    }
  }
}

export interface BashDeps {
  run?: ArgvRunner;
  /** PATH for the child. Default: the daemon's PATH. */
  path?: string;
  home?: string;
}

export function createBashTool(deps: BashDeps = {}): LeadTool {
  const run = deps.run ?? execArgv;
  return {
    name: "Bash",
    description:
      "Run a read-only command in a workspace repo. Allowed: echo, git log/diff/show/status/branch/worktree list (and git -C <repo>), gh pr view/diff/list/checks/status, ls, cat, wc, head, tail, rg. " +
      "One command only: no pipes, redirects, subshells, variables or chaining. Paths must stay inside the repos.",
    effect: "readOnly",
    schema: {
      type: "object",
      properties: { command: { type: "string" }, repo: { type: "string", description: "Repo to run in. Needed only with several repos." } },
      required: ["command"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const ws = workspaceOf(ctx);
        const repo = pickRepo(ws, str(o, "repo", { optional: true }));
        const command = reqStr(o, "command");
        const argv = checkCommand(command, { repos: ws.repos, cwd: repo.path });
        // No secrets from the daemon's env: only what the programs need to find themselves.
        const env: Record<string, string> = {
          PATH: deps.path ?? process.env.PATH ?? "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
          HOME: deps.home ?? process.env.HOME ?? "/",
          LANG: "en_US.UTF-8",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
        };
        const r = await run(argv, { cwd: repo.path, env, timeoutMs: 30_000 });
        const text = clip(r.stdout + (r.stderr ? `${r.stdout ? "\n" : ""}${r.stderr}` : ""));
        if (r.code !== 0) return { ...fail(`${command}: exit ${r.code}`), output: text || `exit ${r.code}` };
        return ok(command.length > 80 ? `${command.slice(0, 80)}…` : command, text || "(no output)");
      }),
  };
}
