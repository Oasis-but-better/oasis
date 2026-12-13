// Command handlers: workspace.create/update/archive/restore/delete, repo.add/attach_github/remove.

import { sep } from "node:path";
import type { CommandArgs, CommandName, Repo, Workspace } from "../contract/index.ts";
import type { CommandContext, CommandHandler } from "../core/index.ts";
import type { UnpushedWork } from "../github/git.ts";
import type { Tx } from "../store/index.ts";
import type { HostsControl, OpenSessionResult } from "./hostsControl.ts";
import { readHostServing } from "./hostSettings.ts";
import { expandPath, slugify, type WorkspaceManager } from "./manager.ts";

type Ctx = Omit<CommandContext, "tx">;

export const repoKey = (workspace: string, repo: string): string => `${workspace}/${repo}`;

function getWs(get: (id: string) => Workspace | undefined, id: string): Workspace {
  const ws = get(id);
  if (!ws) throw new Error(`unknown workspace: ${id}`);
  return ws;
}

function saveWs(tx: Tx, ctx: Ctx, ws: Workspace): void {
  tx.upsert("workspaces", ws.id, ws, ws.id);
  for (const r of ws.repos) tx.upsert("repos", repoKey(ws.id, r.id), r, ws.id);
  tx.afterCommit(() => ctx.bus.emit("state", { entity: "workspace", id: ws.id, value: ws }));
}

export function createWorkspaceHandlers(deps: { manager: WorkspaceManager; hosts?: HostsControl }): CommandHandler<CommandName, never>[] {
  const { manager, hosts } = deps;
  /** After the repos of a workspace change, its Claude host may need another folder or spawn mode. Best effort. */
  const resync = async (ws: Workspace, ctx: Pick<CommandContext, "store">): Promise<void> => {
    if (!hosts || ws.archived) return;
    const serving = readHostServing(ctx.store);
    if (!serving.claude) return;
    await hosts.syncWorkspace(ws, { claude: true, agy: false }).catch(() => undefined);
  };

  const create: CommandHandler<"workspace.create", Workspace> = {
    cmd: "workspace.create",
    async prepare(args: CommandArgs<"workspace.create">, ctx) {
      const src = args.source;
      const id = slugify(args.name);
      if (ctx.store.get("workspaces", id)) throw new Error(`workspace already exists: ${id}`);
      let folder: string;
      let repos: Repo[] = [];
      let managed = true;
      if (src.kind === "folder") {
        const resolved = expandPath(src.path, manager.userHome);
        manager.assertOutsideRoot(resolved);
        managed = false;
        folder = resolved;
        repos = await manager.inspectFolder(id, resolved);
      } else if (src.kind === "empty") {
        folder = manager.makeFolder(id);
      } else {
        folder = manager.makeFolder(id);
        try {
          if (src.kind === "github") for (const slug of src.repos) repos.push(await manager.cloneRepo(id, folder, slug));
          else repos.push(await manager.createRepo(id, folder, src.repo, src.private ?? true));
        } catch (e) {
          manager.removeDir(folder);
          throw e;
        }
      }
      const ws: Workspace = { id, name: args.name, folder, repos, archived: false, managed };
      if (hosts) {
        const serving = readHostServing(ctx.store);
        if (serving.claude || serving.agy) await hosts.syncWorkspace(ws, serving).catch(() => undefined);
      }
      return ws;
    },
    apply(tx, _args, ws, ctx) {
      if (tx.get("workspaces", ws.id)) throw new Error(`workspace already exists: ${ws.id}`);
      saveWs(tx, ctx, ws);
      return ws;
    },
  };

  const update: CommandHandler<"workspace.update", undefined> = {
    cmd: "workspace.update",
    async prepare(args: CommandArgs<"workspace.update">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      // Validate before storing.
      if (args.name !== undefined && !args.name.trim()) throw new Error("workspace name cannot be empty");
      for (const repoId of Object.keys(args.checks ?? {})) if (!ws.repos.some((r) => r.id === repoId)) throw new Error(`unknown repo in ${ws.id}: ${repoId}`);
      return undefined;
    },
    apply(tx, args, _p, ctx) {
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      const next: Workspace = { ...ws, repos: ws.repos.map((r) => ({ ...r })) };
      if (args.name !== undefined) {
        const name = args.name.trim();
        if (!name) throw new Error("workspace name cannot be empty");
        next.name = name;
      }
      for (const [repoId, check] of Object.entries(args.checks ?? {})) {
        const repo = next.repos.find((r) => r.id === repoId);
        if (!repo) throw new Error(`unknown repo in ${ws.id}: ${repoId}`);
        repo.check = check;
      }
      saveWs(tx, ctx, next);
      return next;
    },
  };

  const setArchived = (archived: boolean) => (tx: Tx, workspace: string, ctx: Ctx): Workspace => {
    const ws = getWs((i) => tx.get("workspaces", i), workspace);
    const next = { ...ws, archived };
    saveWs(tx, ctx, next);
    return next;
  };

  const archive: CommandHandler<"workspace.archive", undefined> = {
    cmd: "workspace.archive",
    async prepare(args: CommandArgs<"workspace.archive">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      if (hosts && !ws.archived) await hosts.removeWorkspace(ws);
      return undefined;
    },
    apply: (tx, args, _p, ctx) => setArchived(true)(tx, args.workspace, ctx),
  };

  const restore: CommandHandler<"workspace.restore", undefined> = {
    cmd: "workspace.restore",
    async prepare(args: CommandArgs<"workspace.restore">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      if (hosts && ws.archived) {
        const serving = readHostServing(ctx.store);
        if (serving.claude || serving.agy) await hosts.syncWorkspace({ ...ws, archived: false }, serving).catch(() => undefined);
      }
      return undefined;
    },
    apply: (tx, args, _p, ctx) => setArchived(false)(tx, args.workspace, ctx),
  };

  interface DeletePrepared {
    blocked: UnpushedWork[];
  }

  const del: CommandHandler<"workspace.delete", DeletePrepared> = {
    cmd: "workspace.delete",
    async prepare(args: CommandArgs<"workspace.delete">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      let blocked: UnpushedWork[] = [];
      // Only a managed folder is removed from disk, so only its local work can be lost.
      if (ws.managed === true && !args.keep_files && !args.force) blocked = await manager.checkWork(ws.repos);
      // The hosts run inside the folder: stop them first.
      if (hosts && blocked.length === 0 && !ws.archived) await hosts.removeWorkspace(ws);
      return { blocked };
    },
    apply(tx, args, p, ctx) {
      if (p.blocked.length > 0) return { deleted: false, blocked: p.blocked };
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      for (const r of ws.repos) tx.remove("repos", repoKey(ws.id, r.id));
      tx.remove("workspaces", ws.id);
      // Disk goes only after commit, and only for folders Oasis made. A folder source is never deleted.
      // The folder moves to the Trash, so nothing is lost for good.
      if (ws.managed === true && !args.keep_files) tx.afterCommit(() => void manager.trashDir(ws.folder));
      tx.afterCommit(() => ctx.bus.emit("state", { entity: "workspace", id: ws.id, value: null }));
      return { deleted: true };
    },
  };

  const addRepo: CommandHandler<"repo.add", Repo> = {
    cmd: "repo.add",
    async prepare(args: CommandArgs<"repo.add">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      if (ws.repos.some((r) => r.id === args.repo)) throw new Error(`${args.repo} is already in ${ws.id}`);
      const repo = await (args.create
        ? manager.createRepo(ws.id, ws.folder, args.repo, args.private ?? true)
        : manager.cloneRepo(ws.id, ws.folder, args.repo));
      await resync({ ...ws, repos: [...ws.repos, repo] }, ctx);
      return repo;
    },
    apply(tx, args, repo, ctx) {
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      saveWs(tx, ctx, { ...ws, repos: [...ws.repos, repo] });
      return repo;
    },
  };

  const attachGithub: CommandHandler<"repo.attach_github", Repo> = {
    cmd: "repo.attach_github",
    async prepare(args: CommandArgs<"repo.attach_github">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      const repo = await manager.attachGithub(ws.id, ws.folder, args.path, args.repo, {
        ...(args.private !== undefined ? { private: args.private } : {}),
        ...(args.create !== undefined ? { create: args.create } : {}),
      });
      await resync({ ...ws, repos: [...ws.repos.filter((r) => r.path !== repo.path && r.id !== repo.id), repo] }, ctx);
      return repo;
    },
    apply(tx, args, repo, ctx) {
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      const rest = ws.repos.filter((r) => r.path !== repo.path && r.id !== repo.id);
      for (const old of ws.repos) {
        if (old.path === repo.path && old.id !== repo.id) tx.remove("repos", repoKey(ws.id, old.id));
      }
      saveWs(tx, ctx, { ...ws, repos: [...rest, repo] });
      return repo;
    },
  };

  interface RemovePrepared {
    deleteCheckout: boolean;
  }

  const removeRepo: CommandHandler<"repo.remove", RemovePrepared> = {
    cmd: "repo.remove",
    async prepare(args: CommandArgs<"repo.remove">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      const repo = ws.repos.find((r) => r.id === args.repo);
      if (!repo) throw new Error(`${args.repo} is not in ${ws.id}`);
      await resync({ ...ws, repos: ws.repos.filter((r) => r.id !== args.repo) }, ctx);
      return { deleteCheckout: (await manager.checkWork([repo])).length === 0 };
    },
    apply(tx, args, p, ctx) {
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      if (!ws.repos.some((r) => r.id === args.repo)) throw new Error(`${args.repo} is not in ${ws.id}`);
      const repo = ws.repos.find((r) => r.id === args.repo)!;
      tx.remove("repos", repoKey(ws.id, args.repo));
      const inside = repo.path.startsWith(ws.folder + sep);
      const rm = p.deleteCheckout && ws.managed === true && inside;
      if (rm) tx.afterCommit(() => manager.removeDir(repo.path));
      saveWs(tx, ctx, { ...ws, repos: ws.repos.filter((r) => r.id !== args.repo) });
      return { removed: true, checkout_deleted: rm };
    },
  };

  const openSession: CommandHandler<"workspace.open_session", OpenSessionResult> = {
    cmd: "workspace.open_session",
    async prepare(args: CommandArgs<"workspace.open_session">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      if (!hosts) throw new Error("hosts control is not available");
      return hosts.openSession(ws, args.harness, readHostServing(ctx.store));
    },
    apply(_tx, _args, result) {
      return result;
    },
  };

  return [create, update, archive, restore, del, openSession, addRepo, attachGithub, removeRepo] as unknown as CommandHandler<CommandName, never>[];
}
