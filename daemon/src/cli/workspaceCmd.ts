// `oasis workspace new|add|list|remove`. Workspaces are plain folders; the registry is config.json.

import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { flagStr, flagValues } from "./args.ts";
import type { Args } from "./args.ts";
import { readConfig, workspacesRoot, writeConfig } from "./config.ts";
import type { Config, WorkspaceEntry } from "./config.ts";
import type { CliContext } from "./context.ts";
import { disableClaudeHost, onWorkspaceAdded, resolveHostChoice } from "./hosts.ts";
import { originSlug } from "../github/git.ts";
import { expandPath, NAME_RE, slugify } from "../workspace/manager.ts";
import { fetchRepo, localWork, makeFolder, ownedLogins, planRepo, reposIn, removeIfEmpty } from "../workspace/local.ts";

const USAGE = `usage: oasis workspace new <name> [--repo owner/name ...] [--create owner/name] [--public]
       oasis workspace add <path> [--name <name>]
         (new and add: --claude|--no-claude --agy|--no-agy, else asked)
       oasis workspace list
       oasis workspace remove <name> [--delete]`;

function register(ctx: CliContext, config: Config, ws: WorkspaceEntry): void {
  config.workspaces = [...config.workspaces.filter((w) => w.name !== ws.name), ws];
  writeConfig(ctx.paths, config);
}

async function create(ctx: CliContext, args: Args, nameArg: string | undefined): Promise<number> {
  const { io } = ctx;
  if (!nameArg) return (io.say(USAGE), 1);
  const config = readConfig(ctx.paths);
  const name = slugify(nameArg);
  if (config.workspaces.some((w) => w.name === name)) return (io.say(`workspace already exists: ${name}`), 1);
  const folder = join(workspacesRoot(ctx.paths, config), name);
  const repos = flagValues(args, "--repo");
  const created = flagStr(args, "--create");
  try {
    const owned = repos.length > 0 ? await ownedLogins(ctx.runner) : [];
    const plans = repos.map((r) => planRepo(r, owned));
    if (created && !/^[^/]+\/[^/]+$/.test(created)) throw new Error(`repo must be "owner/name": ${created}`);
    if (created && !NAME_RE.test(created.split("/")[1]!)) throw new Error(`bad repo name: ${created}`);
    makeFolder(folder);
    try {
      for (const p of plans) {
        const f = await fetchRepo(ctx.runner, folder, p);
        io.say(`${f.how === "fork" ? "forked" : "cloned"} ${f.slug}`);
      }
      if (created) {
        await fetchRepo(ctx.runner, folder, { slug: created, how: "create", private: !args.flags.has("--public") });
        io.say(`created ${created}`);
      }
    } catch (e) {
      removeIfEmpty(folder);
      throw e;
    }
  } catch (e) {
    io.say((e as Error).message);
    return 1;
  }
  const ws = { name, path: folder };
  register(ctx, config, ws);
  io.say(`workspace ${name}: ${folder}`);
  for (const l of await onWorkspaceAdded(ctx, ws, config, await resolveHostChoice(ctx, args, config))) io.say(l);
  return 0;
}

async function add(ctx: CliContext, args: Args, pathArg: string | undefined): Promise<number> {
  const { io } = ctx;
  if (!pathArg) return (io.say(USAGE), 1);
  const path = expandPath(pathArg, ctx.paths.userHome);
  if (!existsSync(path) || !statSync(path).isDirectory()) return (io.say(`not a folder: ${path}`), 1);
  const config = readConfig(ctx.paths);
  const name = slugify(flagStr(args, "--name") ?? basename(path));
  const taken = config.workspaces.find((w) => w.name === name);
  if (taken && taken.path !== path) return (io.say(`workspace name ${name} is used by ${taken.path}; pass --name`), 1);
  const ws = { name, path };
  register(ctx, config, ws);
  io.say(`workspace ${name}: ${path}`);
  for (const l of await onWorkspaceAdded(ctx, ws, config, await resolveHostChoice(ctx, args, config))) io.say(l);
  return 0;
}

async function list(ctx: CliContext): Promise<number> {
  const config = readConfig(ctx.paths);
  if (config.workspaces.length === 0) return (ctx.io.say("no workspaces. Create one: oasis workspace new <name>"), 0);
  for (const w of config.workspaces) {
    const repos = await Promise.all(reposIn(w.path).map(async (r) => (await originSlug(r)) ?? basename(r)));
    ctx.io.say(`${w.name}  ${w.path}${existsSync(w.path) ? "" : "  (missing)"}${repos.length > 0 ? `  [${repos.join(", ")}]` : ""}`);
  }
  return 0;
}

async function remove(ctx: CliContext, args: Args, name: string | undefined): Promise<number> {
  const { io } = ctx;
  if (!name) return (io.say(USAGE), 1);
  const config = readConfig(ctx.paths);
  const ws = config.workspaces.find((w) => w.name === name);
  if (!ws) return (io.say(`unknown workspace: ${name}`), 1);
  if (args.flags.has("--delete") && existsSync(ws.path)) {
    const work = await localWork(ws.path);
    if (work.length > 0) {
      io.say(`not deleting ${ws.path}: local work that no remote has`);
      for (const w of work) io.say(`  ${w.repo}: ${w.unpushed_commits} unpushed, ${w.uncommitted_changes ? "uncommitted changes, " : ""}${w.stashes} stashes, ${w.open_worktrees.length} worktrees${w.ignored_files ? ", secret-like ignored files" : ""}`);
      return 1;
    }
  }
  await disableClaudeHost(ctx, ws.name);
  config.workspaces = config.workspaces.filter((w) => w.name !== name);
  writeConfig(ctx.paths, config);
  io.say(`unregistered ${name}`);
  if (args.flags.has("--delete") && existsSync(ws.path)) {
    mkdirSync(ctx.paths.trash, { recursive: true });
    let dest = join(ctx.paths.trash, basename(ws.path));
    if (existsSync(dest)) dest = `${dest}-${ctx.clock.now().getTime()}`;
    renameSync(ws.path, dest);
    io.say(`moved ${ws.path} to ${dest}`);
  }
  return 0;
}

export async function runWorkspace(ctx: CliContext, args: Args): Promise<number> {
  const [, sub, arg] = args.positional;
  switch (sub) {
    case "new": return create(ctx, args, arg);
    case "add": return add(ctx, args, arg);
    case "list": return list(ctx);
    case "remove": return remove(ctx, args, arg);
    default: return (ctx.io.say(USAGE), 1);
  }
}
