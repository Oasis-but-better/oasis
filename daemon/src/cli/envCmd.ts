// `oasis env [<workspace> [<repo>]]` and `oasis env set <workspace> <repo> KEY`. Works on the repos' .env files directly (the daemon is not needed).
// A value is asked with `io.secret`, written to the file, and never printed.

import { ENV_KEY_RE } from "../contract/guards.ts";
import type { EnvFile, Repo, Workspace } from "../contract/index.ts";
import { envFiles, setEnv } from "../workspace/env.ts";
import type { Args } from "./args.ts";
import { flagStr } from "./args.ts";
import type { CliContext } from "./context.ts";
import { listWorkspaces } from "./wsStore.ts";

const USAGE = `usage: oasis env [<workspace> [<repo>]]
       oasis env set <workspace> <repo> KEY [--file <path>] [--exclude]
         (the value is asked with no echo, or read from stdin; never an argument)`;

const setCount = (f: EnvFile) => f.keys.filter((k) => k.set).length;
const missing = (f: EnvFile) => f.keys.filter((k) => !k.set).map((k) => k.key);

/** A repo by its id ("owner/name") or, when unique in the workspace, by its name. */
export function findRepo(ws: Workspace, name: string): Repo | undefined {
  return ws.repos.find((r) => r.id === name) ?? (ws.repos.filter((r) => r.id.split("/").pop() === name).length === 1 ? ws.repos.find((r) => r.id.split("/").pop() === name) : undefined);
}

/** `.env  3 of 8 set  missing: A, B` */
export const envLine = (f: EnvFile): string => `${f.path}  ${setCount(f)} of ${f.keys.length} set${missing(f).length > 0 ? `  missing: ${missing(f).join(", ")}` : ""}`;

function keyWord(k: EnvFile["keys"][number]): string {
  return k.set ? "set" : k.in_env ? "missing" : "template only";
}

async function status(ctx: CliContext, wsName: string | undefined, repoName: string | undefined): Promise<number> {
  const { io } = ctx;
  const all = listWorkspaces(ctx).filter((w) => !w.archived);
  const wss = wsName ? all.filter((w) => w.id === wsName) : all;
  if (wsName && wss.length === 0) return (io.say(`unknown workspace: ${wsName}`), 1);
  for (const w of wss) {
    const repos = repoName ? [findRepo(w, repoName)].filter((r): r is Repo => r !== undefined) : w.repos;
    if (repoName && repos.length === 0) return (io.say(`unknown repo in ${w.id}: ${repoName}`), 1);
    for (const r of repos) {
      const files = await envFiles(r.path).catch(() => [] as EnvFile[]);
      if (files.length === 0) io.say(`${w.id}  ${r.id}  no env file`);
      for (const f of files) {
        io.say(`${w.id}  ${r.id}  ${envLine(f)}`);
        if (repoName) for (const k of f.keys) io.say(`  ${k.key}  ${keyWord(k)}`);
      }
    }
  }
  return 0;
}

async function set(ctx: CliContext, args: Args): Promise<number> {
  const { io } = ctx;
  const [, , wsName, repoName, key, ...extra] = args.positional;
  // `KEY=value` or a second word would put a value on the command line: refuse without repeating it.
  if (!wsName || !repoName || !key || extra.length > 0 || key.includes("=")) return (io.say(USAGE), 1);
  if (!ENV_KEY_RE.test(key)) return (io.say(`bad env key: ${key}`), 1);
  const ws = listWorkspaces(ctx).find((w) => w.id === wsName);
  if (!ws) return (io.say(`unknown workspace: ${wsName}`), 1);
  const repo = findRepo(ws, repoName);
  if (!repo) return (io.say(`unknown repo in ${ws.id}: ${repoName}`), 1);
  let path = flagStr(args, "--file");
  if (!path) {
    const files = await envFiles(repo.path).catch(() => [] as EnvFile[]);
    if (files.length > 1) return (io.say(`${repo.id} has several env files; pass --file: ${files.map((f) => f.path).join(", ")}`), 1);
    path = files[0]?.path ?? ".env";
  }
  if (!io.secret) return (io.say("cannot ask for a value here"), 1);
  const value = await io.secret(`Value for ${key}:`);
  try {
    await setEnv(repo.path, { path, values: { [key]: value }, ...(args.flags.has("--exclude") ? { exclude: true } : {}) });
  } catch (e) {
    const m = (e as Error).message;
    io.say(m);
    if (m.startsWith("env_not_ignored")) io.say("Run again with --exclude to add it to this clone's git exclude.");
    return 1;
  }
  io.say(`set ${key} in ${ws.id}/${repo.id} ${path}`);
  return 0;
}

export async function runEnv(ctx: CliContext, args: Args): Promise<number> {
  const [, first, second, third] = args.positional;
  if (first === "set") return set(ctx, args);
  if (args.positional.length > 3 || third !== undefined) return (ctx.io.say(USAGE), 1);
  return status(ctx, first, second);
}
