// Command handlers: workspace.create/update/archive/restore/delete, repo.add/attach_github/remove.

import { sep } from "node:path";
import type { CommandArgs, CommandName, Repo, Workspace, WorkspaceHosts } from "../contract/index.ts";
import type { CommandContext, CommandHandler } from "../core/index.ts";
import type { UnpushedWork } from "../github/git.ts";
import type { Tx } from "../store/index.ts";
import type { HostsControl } from "./hostsControl.ts";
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
  const others = (ctx: Pick<CommandContext, "store">, id: string): Workspace[] => ctx.store.list<Workspace>("workspaces").filter((w) => w.id !== id);
  /** After the repos of a workspace change, its Claude host may need another folder or spawn mode. Best effort. */
  const resync = async (ws: Workspace, ctx: Pick<CommandContext, "store">): Promise<void> => {
    if (!hosts || ws.archived || ws.hosts?.claude !== true) return;
    await hosts.apply(ws, { claude: true }, others(ctx, ws.id)).catch(() => undefined);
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
      const ws: Workspace = { id, name: args.name, folder, repos, archived: false, managed, ...(args.hosts ? { hosts: args.hosts } : {}) };
      if (hosts && args.hosts) {
        try {
          await hosts.apply(ws, args.hosts, others(ctx, id));
        } catch (e) {
          if (managed) manager.removeDir(folder);
          throw e;
        }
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
      // Validate before any host changes.
      if (args.name !== undefined && !args.name.trim()) throw new Error("workspace name cannot be empty");
      for (const repoId of Object.keys(args.checks ?? {})) if (!ws.repos.some((r) => r.id === repoId)) throw new Error(`unknown repo in ${ws.id}: ${repoId}`);
      if (!hosts || !args.hosts) return undefined;
      if (ws.archived) return undefined;
      const prev = ws.hosts ?? {};
      // An agent already off stays off: nothing to stop. Anything else is applied again, which is idempotent.
      const change: WorkspaceHosts = {};
      if (args.hosts.claude !== undefined) change.claude = args.hosts.claude;
      if (args.hosts.agy !== undefined && (args.hosts.agy || prev.agy)) change.agy = args.hosts.agy;
      if (Object.keys(change).length > 0) await hosts.apply({ ...ws, hosts: { ...prev, ...args.hosts } }, change, others(ctx, ws.id), prev);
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
      if (args.hosts) next.hosts = { ...ws.hosts, ...args.hosts };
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
      if (hosts && !ws.archived && (ws.hosts?.claude || ws.hosts?.agy)) await hosts.remove(ws, others(ctx, ws.id));
      return undefined;
    },
    apply: (tx, args, _p, ctx) => setArchived(true)(tx, args.workspace, ctx),
  };

  const restore: CommandHandler<"workspace.restore", undefined> = {
    cmd: "workspace.restore",
    // The flags stayed with the workspace: bring its hosts back.
    async prepare(args: CommandArgs<"workspace.restore">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      const on: WorkspaceHosts = {};
      if (ws.hosts?.claude) on.claude = true;
      if (ws.hosts?.agy) on.agy = true;
      if (hosts && ws.archived && Object.keys(on).length > 0) await hosts.apply({ ...ws, archived: false }, on, others(ctx, ws.id));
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
      if (hosts && blocked.length === 0 && !ws.archived) await hosts.remove(ws, others(ctx, ws.id));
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

  return [create, update, archive, restore, del, addRepo, attachGithub, removeRepo] as unknown as CommandHandler<CommandName, never>[];
}
