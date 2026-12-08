// `oasis env [<workspace> [<repo>]]`, `oasis env set|unset <workspace> <repo> KEY` and `oasis env template <workspace> <repo>`. Works on the repos' .env files directly (the daemon is not needed).
// A value is asked with `io.secret`, written to the file, and never printed.

import { ENV_KEY_RE } from "../contract/guards.ts";
import type { EnvFile, Repo, Workspace } from "../contract/index.ts";
import { envFiles, revealEnv, setEnv, templateEnv } from "../workspace/env.ts";
import type { Args } from "./args.ts";
import { flagStr, flagValues } from "./args.ts";
import type { CliContext } from "./context.ts";
import { listWorkspaces } from "./wsStore.ts";

const USAGE = `usage: oasis env [<workspace> [<repo>]]
       oasis env set <workspace> <repo> KEY [--file <path>] [--exclude] [--template]
       oasis env unset <workspace> <repo> KEY [--file <path>] [--template]
       oasis env template <workspace> <repo> [--file <path>] [--remove KEY]...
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

/** The workspace, repo and `.env` path named on the command line, or a printed refusal. */
async function target(ctx: CliContext, args: Args, wsName: string, repoName: string): Promise<{ ws: Workspace; repo: Repo; path: string } | undefined> {
  const { io } = ctx;
  const ws = listWorkspaces(ctx).find((w) => w.id === wsName);
  if (!ws) return void io.say(`unknown workspace: ${wsName}`);
  const repo = findRepo(ws, repoName);
  if (!repo) return void io.say(`unknown repo in ${ws.id}: ${repoName}`);
  let path = flagStr(args, "--file");
  if (!path) {
    const files = await envFiles(repo.path).catch(() => [] as EnvFile[]);
    if (files.length > 1) return void io.say(`${repo.id} has several env files; pass --file: ${files.map((f) => f.path).join(", ")}`);
    path = files[0]?.path ?? ".env";
  }
  return { ws, repo, path };
}

/** The template line a change printed: which keys went into or out of which file. */
async function syncTemplate(ctx: CliContext, t: { repo: Repo; path: string }, change: { add?: string[]; remove?: string[] }): Promise<boolean> {
  try {
    const f = await templateEnv(t.repo.path, { path: t.path, ...change });
    ctx.io.say(`template ${f.template ?? "(none)"}: ${change.add?.length ? `added ${change.add.join(", ")}` : ""}${change.add?.length && change.remove?.length ? "; " : ""}${change.remove?.length ? `removed ${change.remove.join(", ")}` : ""}`);
    return true;
  } catch (e) {
    ctx.io.say((e as Error).message);
    return false;
  }
}

async function set(ctx: CliContext, args: Args): Promise<number> {
  const { io } = ctx;
  const [, , wsName, repoName, key, ...extra] = args.positional;
  // `KEY=value` or a second word would put a value on the command line: refuse without repeating it.
  if (!wsName || !repoName || !key || extra.length > 0 || key.includes("=")) return (io.say(USAGE), 1);
  if (!ENV_KEY_RE.test(key)) return (io.say(`bad env key: ${key}`), 1);
  const t = await target(ctx, args, wsName, repoName);
  if (!t) return 1;
  if (!io.secret) return (io.say("cannot ask for a value here"), 1);
  const value = await io.secret(`Value for ${key}:`);
  try {
    await setEnv(t.repo.path, { path: t.path, values: { [key]: value }, ...(args.flags.has("--exclude") ? { exclude: true } : {}) });
  } catch (e) {
    const m = (e as Error).message;
    io.say(m);
    if (m.startsWith("env_not_ignored")) io.say("Run again with --exclude to add it to this clone's git exclude.");
    return 1;
  }
  io.say(`set ${key} in ${t.ws.id}/${t.repo.id} ${t.path}`);
  if (args.flags.has("--template") && !(await syncTemplate(ctx, t, { add: [key] }))) return 1;
  return 0;
}

async function unset(ctx: CliContext, args: Args): Promise<number> {
  const { io } = ctx;
  const [, , wsName, repoName, key, ...extra] = args.positional;
  if (!wsName || !repoName || !key || extra.length > 0 || key.includes("=")) return (io.say(USAGE), 1);
  if (!ENV_KEY_RE.test(key)) return (io.say(`bad env key: ${key}`), 1);
  const t = await target(ctx, args, wsName, repoName);
  if (!t) return 1;
  const have = await revealEnv(t.repo.path, t.path).then((r) => Object.hasOwn(r.values, key), () => false);
  if (!have) return (io.say(`${key} is not in ${t.path}`), 1);
  try {
    await setEnv(t.repo.path, { path: t.path, values: { [key]: null }, ...(args.flags.has("--exclude") ? { exclude: true } : {}) });
  } catch (e) {
    const m = (e as Error).message;
    io.say(m);
    if (m.startsWith("env_not_ignored")) io.say("Run again with --exclude to add it to this clone's git exclude.");
    return 1;
  }
  io.say(`removed ${key} from ${t.ws.id}/${t.repo.id} ${t.path}`);
  if (args.flags.has("--template") && !(await syncTemplate(ctx, t, { remove: [key] }))) return 1;
  return 0;
}

/** Adds every key that is only in `.env` to the template, or with `--remove` removes those keys from it. */
async function template(ctx: CliContext, args: Args): Promise<number> {
  const { io } = ctx;
  const [, , wsName, repoName, ...extra] = args.positional;
  if (!wsName || !repoName || extra.length > 0) return (io.say(USAGE), 1);
  const remove = flagValues(args, "--remove");
  if (args.flags.get("--remove") === true || remove.some((k) => !ENV_KEY_RE.test(k))) return (io.say("--remove needs valid key names"), 1);
  const t = await target(ctx, args, wsName, repoName);
  if (!t) return 1;
  if (remove.length > 0) {
    const file = (await envFiles(t.repo.path).catch(() => [] as EnvFile[])).find((f) => f.path === t.path);
    if (!file?.template) return (io.say(`no template next to ${t.path}`), 1);
    return (await syncTemplate(ctx, t, { remove })) ? 0 : 1;
  }
  const file = (await envFiles(t.repo.path).catch(() => [] as EnvFile[])).find((f) => f.path === t.path);
  const add = (file?.keys ?? []).filter((k) => k.in_env && !k.in_template).map((k) => k.key);
  if (add.length === 0) return (io.say(`nothing to add: every key in ${t.path} is in the template`), 0);
  return (await syncTemplate(ctx, t, { add })) ? 0 : 1;
}

export async function runEnv(ctx: CliContext, args: Args): Promise<number> {
  const [, first, second, third] = args.positional;
  if (first === "set") return set(ctx, args);
  if (first === "unset") return unset(ctx, args);
  if (first === "template") return template(ctx, args);
  if (args.positional.length > 3 || third !== undefined) return (ctx.io.say(USAGE), 1);
  return status(ctx, first, second);
}
