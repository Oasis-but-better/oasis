// `oasis workspace new|add|list|remove`. Workspaces are plain folders; the registry is the daemon's store (`wsStore.ts`).

import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { flagStr, flagValues } from "./args.ts";
import type { Args } from "./args.ts";
import { readConfig } from "./config.ts";
import type { CliContext } from "./context.ts";
import { disableClaudeHost, entryOf, onWorkspaceAdded, resolveHostChoice } from "./hosts.ts";
import { listWorkspaces, workspaceCommand } from "./wsStore.ts";
import { expandPath, NAME_RE, SLUG_RE, slugify } from "../workspace/manager.ts";
import { localWork } from "../workspace/local.ts";

const USAGE = `usage: oasis workspace new <name> [--repo owner/name ...] [--create owner/name] [--public]
       oasis workspace add <path> [--name <name>]
         (new and add: --claude|--no-claude --agy|--no-agy, else asked)
       oasis workspace list
       oasis workspace remove <name> [--delete]`;

async function create(ctx: CliContext, args: Args, nameArg: string | undefined): Promise<number> {
  const { io } = ctx;
  if (!nameArg) return (io.say(USAGE), 1);
  const config = readConfig(ctx.paths);
  const id = slugify(nameArg);
  if (listWorkspaces(ctx).some((w) => w.id === id)) return (io.say(`workspace already exists: ${id}`), 1);
  const repos = flagValues(args, "--repo");
  const created = flagStr(args, "--create");
  for (const r of repos) if (!SLUG_RE.test(r)) return (io.say(`repo must be "owner/name": ${r}`), 1);
  if (created && (!SLUG_RE.test(created) || !NAME_RE.test(created.split("/")[1]!))) return (io.say(`repo must be "owner/name": ${created}`), 1);
  const choice = await resolveHostChoice(ctx, args, config);
  const made = await workspaceCommand(ctx, "workspace.create", { name: nameArg, source: { kind: "empty" }, hosts: choice });
  if (!made.ok) return (io.say(made.error ?? "workspace.create failed"), 1);
  let added = 0;
  const jobs = [...repos.map((repo) => ({ repo, create: false })), ...(created ? [{ repo: created, create: true }] : [])];
  for (const j of jobs) {
    const r = await workspaceCommand(ctx, "repo.add", { workspace: id, repo: j.repo, ...(j.create ? { create: true, private: !args.flags.has("--public") } : {}) });
    if (!r.ok) {
      io.say(r.error ?? `repo.add ${j.repo} failed`);
      // Nothing cloned yet: do not leave an empty workspace behind.
      if (added === 0) await workspaceCommand(ctx, "workspace.delete", { workspace: id });
      return 1;
    }
    io.say(`${j.create ? "created" : "added"} ${j.repo}`);
    added++;
  }
  const ws = listWorkspaces(ctx).find((w) => w.id === id);
  io.say(`workspace ${id}: ${ws?.folder ?? ""}`);
  if (ws) for (const l of await onWorkspaceAdded(ctx, entryOf(ws), config, choice)) io.say(l);
  return 0;
}

async function add(ctx: CliContext, args: Args, pathArg: string | undefined): Promise<number> {
  const { io } = ctx;
  if (!pathArg) return (io.say(USAGE), 1);
  const path = expandPath(pathArg, ctx.paths.userHome);
  if (!existsSync(path) || !statSync(path).isDirectory()) return (io.say(`not a folder: ${path}`), 1);
  const config = readConfig(ctx.paths);
  const name = flagStr(args, "--name") ?? basename(path);
  const id = slugify(name);
  const taken = listWorkspaces(ctx).find((w) => w.id === id);
  if (taken && taken.folder !== path) return (io.say(`workspace name ${id} is used by ${taken.folder}; pass --name`), 1);
  if (taken) return (io.say(`workspace ${id}: ${path} (already registered)`), 0);
  const choice = await resolveHostChoice(ctx, args, config);
  const r = await workspaceCommand(ctx, "workspace.create", { name, source: { kind: "folder", path }, hosts: choice });
  if (!r.ok) return (io.say(r.error ?? "workspace.create failed"), 1);
  io.say(`workspace ${id}: ${path}`);
  for (const l of await onWorkspaceAdded(ctx, { name: id, path }, config, choice)) io.say(l);
  return 0;
}

async function list(ctx: CliContext): Promise<number> {
  const all = listWorkspaces(ctx).filter((w) => !w.archived);
  if (all.length === 0) return (ctx.io.say("no workspaces. Create one: oasis workspace new <name>"), 0);
  for (const w of all) {
    const repos = w.repos.map((r) => r.id);
    const hosts = [w.hosts?.claude ? "claude" : "", w.hosts?.agy ? "agy" : ""].filter(Boolean).join("+");
    ctx.io.say(`${w.id}  ${w.folder}${existsSync(w.folder) ? "" : "  (missing)"}${hosts ? `  hosts: ${hosts}` : ""}${repos.length > 0 ? `  [${repos.join(", ")}]` : ""}`);
  }
  return 0;
}

async function remove(ctx: CliContext, args: Args, name: string | undefined): Promise<number> {
  const { io } = ctx;
  if (!name) return (io.say(USAGE), 1);
  const ws = listWorkspaces(ctx).find((w) => w.id === name);
  if (!ws) return (io.say(`unknown workspace: ${name}`), 1);
  const del = args.flags.has("--delete") && existsSync(ws.folder);
  if (del) {
    const work = await localWork(ws.folder);
    if (work.length > 0) {
      io.say(`not deleting ${ws.folder}: local work that no remote has`);
      for (const w of work) io.say(`  ${w.repo}: ${w.unpushed_commits} unpushed, ${w.uncommitted_changes ? "uncommitted changes, " : ""}${w.stashes} stashes, ${w.open_worktrees.length} worktrees${w.ignored_files ? ", secret-like ignored files" : ""}`);
      return 1;
    }
  }
  await disableClaudeHost(ctx, ws.id);
  // Unregister only: the files stay, whatever the workspace's own `managed` flag says.
  const r = await workspaceCommand(ctx, "workspace.delete", { workspace: ws.id, keep_files: true });
  if (!r.ok) return (io.say(r.error ?? "workspace.delete failed"), 1);
  io.say(`unregistered ${ws.id}`);
  if (del) {
    mkdirSync(ctx.paths.trash, { recursive: true });
    let dest = join(ctx.paths.trash, basename(ws.folder));
    if (existsSync(dest)) dest = `${dest}-${ctx.clock.now().getTime()}`;
    renameSync(ws.folder, dest);
    io.say(`moved ${ws.folder} to ${dest}`);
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
