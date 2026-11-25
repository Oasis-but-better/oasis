// Command handlers: workspace.create/update/archive/restore/delete, repo.add/remove.
// Clones, folder work and the unpushed-work check run in `prepare`; `apply` writes state only.

import type { CommandArgs, CommandName, PullRequest, Repo, Task, Workspace, WorkerProvider } from "../contract/index.ts";
import type { CommandContext, CommandHandler } from "../core/index.ts";
import type { UnpushedWork } from "../github/git.ts";
import type { Tx } from "../store/index.ts";
import { sep } from "node:path";
import { checkModel } from "../workers/model.ts";
import { slugify, type WorkspaceManager } from "./manager.ts";

type Ctx = Omit<CommandContext, "tx">;

/** Hook into stream E. Archive calls `stop` or `finish` before the flag flips. */
export interface WorkerControl {
  stop(workspace: string): Promise<void>;
  finish(workspace: string): Promise<void>;
  /** The workspace was deleted: drop what the workers kept for it outside the workspace folder (checkpoint refs in the repos). */
  forget?(workspace: Workspace): Promise<void>;
}

export const noWorkers: WorkerControl = { async stop() {}, async finish() {} };

/** Repo rows are keyed by workspace too: the same repo can sit in two workspaces. */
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

export function createWorkspaceHandlers(deps: { manager: WorkspaceManager; workers?: WorkerControl }): CommandHandler<CommandName, never>[] {
  const { manager } = deps;
  const workers = deps.workers ?? noWorkers;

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
        manager.assertOutsideRoot(src.path);
        managed = false;
        folder = src.path;
        repos = await manager.inspectFolder(id, src.path);
      } else {
        folder = manager.makeFolder(id);
        try {
          if (src.kind === "github") for (const slug of src.repos) repos.push(await manager.cloneRepo(id, folder, slug));
          else repos.push(await manager.createRepo(id, folder, src.repo));
        } catch (e) {
          manager.removeDir(folder);
          throw e;
        }
      }
      return {
        id, name: args.name, folder, repos, memory: [],
        agent_provider: args.agent_provider, ...(args.agent_model ? { agent_model: args.agent_model } : {}),
        worker_provider: args.worker_provider, archived: false, managed,
      };
    },
    apply(tx, _args, ws, ctx) {
      if (tx.get("workspaces", ws.id)) throw new Error(`workspace already exists: ${ws.id}`);
      saveWs(tx, ctx, ws);
      return ws;
    },
  };

  const update: CommandHandler<"workspace.update", undefined> = {
    cmd: "workspace.update",
    apply(tx, args, _p, ctx) {
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      const next: Workspace = { ...ws, repos: ws.repos.map((r) => ({ ...r })) };
      if (args.memory !== undefined) next.memory = args.memory;
      if (args.agent_provider !== undefined) {
        // A model id belongs to its provider: a new provider without a new model falls back to its default.
        if (args.agent_provider !== ws.agent_provider && args.agent_model === undefined) delete next.agent_model;
        next.agent_provider = args.agent_provider;
      }
      if (args.agent_model !== undefined) {
        if (args.agent_model === "") delete next.agent_model;
        else next.agent_model = args.agent_model;
      }
      if (args.context_limit !== undefined) {
        const n = args.context_limit;
        if (n === null) delete next.context_limit;
        else if (!Number.isInteger(n) || n < 1) throw new Error("context_limit must be a whole number of tokens, 1 or more");
        else next.context_limit = n;
      }
      if (args.worker_provider !== undefined) next.worker_provider = args.worker_provider;
      if (args.worker_models !== undefined) {
        const models = { ...(ws.worker_models ?? {}) };
        for (const [p, m] of Object.entries(args.worker_models) as [WorkerProvider, string | null][]) {
          const id = m === null ? undefined : checkModel(m);
          if (id) models[p] = id;
          else delete models[p];
        }
        if (Object.keys(models).length > 0) next.worker_models = models;
        else delete next.worker_models;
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
      getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      if (args.workers === "stop") await workers.stop(args.workspace);
      else await workers.finish(args.workspace);
    },
    apply: (tx, args, _p, ctx) => setArchived(true)(tx, args.workspace, ctx),
  };

  const restore: CommandHandler<"workspace.restore", undefined> = {
    cmd: "workspace.restore",
    apply: (tx, args, _p, ctx) => setArchived(false)(tx, args.workspace, ctx),
  };

  interface DeletePrepared {
    blocked: UnpushedWork[];
  }

  const del: CommandHandler<"workspace.delete", DeletePrepared> = {
    cmd: "workspace.delete",
    async prepare(args: CommandArgs<"workspace.delete">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      const blocked = await manager.checkWork(ws.repos);
      return { blocked: args.force ? [] : blocked };
    },
    apply(tx, args, p, ctx) {
      if (p.blocked.length > 0) return { deleted: false, blocked: p.blocked };
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      for (const r of ws.repos) tx.remove("repos", repoKey(ws.id, r.id));
      for (const t of ctx.store.list<Task>("tasks", ws.id)) tx.remove("tasks", String(t.id));
      for (const pr of ctx.store.list<PullRequest>("prs", ws.id)) tx.remove("prs", String(pr.id));
      tx.remove("workspaces", ws.id);
      // Disk goes only after commit, and only for folders Oasis made. A folder source is never deleted.
      if (ws.managed === true) tx.afterCommit(() => manager.removeDir(ws.folder));
      tx.afterCommit(() => void workers.forget?.(ws).catch(() => undefined));
      tx.afterCommit(() => ctx.bus.emit("state", { entity: "workspace", id: ws.id, value: null }));
      return { deleted: true };
    },
  };

  const addRepo: CommandHandler<"repo.add", Repo> = {
    cmd: "repo.add",
    async prepare(args: CommandArgs<"repo.add">, ctx) {
      const ws = getWs((i) => ctx.store.get("workspaces", i), args.workspace);
      if (ws.repos.some((r) => r.id === args.repo)) throw new Error(`${args.repo} is already in ${ws.id}`);
      return manager.cloneRepo(ws.id, ws.folder, args.repo);
    },
    apply(tx, args, repo, ctx) {
      const ws = getWs((i) => tx.get("workspaces", i), args.workspace);
      saveWs(tx, ctx, { ...ws, repos: [...ws.repos, repo] });
      tx.appendEvent(`agent:${ws.id}`, { type: "user_action", action: "add_repo", repo: repo.id, source: ctx.source ?? "ios" });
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
      // The checkout leaves disk only when nothing would be lost; otherwise it stays, unlinked.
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
      tx.appendEvent(`agent:${ws.id}`, { type: "user_action", action: "remove_repo", repo: args.repo, source: ctx.source ?? "ios" });
      return { removed: true, checkout_deleted: rm };
    },
  };

  return [create, update, archive, restore, del, addRepo, removeRepo] as unknown as CommandHandler<CommandName, never>[];
}
