// Command handlers: repo.fetch, repo.pull, repo.checkout, repo.run_check, pr.merge, pr.close.
// Side effects on GitHub, git, and local shell checks happen in `prepare` (async, outside tx);
// `apply` emits fresh `state` frames onto the bus after commit.

import { spawn } from "node:child_process";
import type {
  CommandArgs, CommandName, EntityName, GhPrDetail, HandoffReceiveResult, HandoffSaved, MergeMethod, Repo, RepoCheckResult, RepoOverview,
  Settings, Workspace, WorkspaceStatus,
} from "../contract/index.ts";
import { systemClock, type Clock, type CommandContext, type CommandHandler } from "../core/index.ts";
import type { Tx } from "../store/index.ts";
import type { GitHub } from "./gh.ts";
import { git, hasRemote, listWorktrees } from "./git.ts";
import { HandoffError, readWorkspaceStatus, receiveHandoff, saveHandoff, type HandoffEnv } from "./handoff.ts";
import type { RepoReader } from "./overview.ts";

export const SETTINGS_ID = "global";

const MAX_CHECK_BYTES = 64 * 1024;
const CHECK_TIMEOUT_MS = 10 * 60_000;

export type ShellRunner = (
  command: string,
  cwd: string,
) => Promise<{ exitCode: number; output: string; durationMs: number }>;

export function spawnShellRunner(): ShellRunner {
  return (command, cwd) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const child = spawn("sh", ["-lc", command], {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", CI: "false" },
      });
      const chunks: Buffer[] = [];
      let total = 0;
      let timedOut = false;

      const append = (chunk: Buffer) => {
        if (total >= MAX_CHECK_BYTES) return;
        const room = MAX_CHECK_BYTES - total;
        const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
        chunks.push(slice);
        total += slice.length;
      };

      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, CHECK_TIMEOUT_MS);

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        const durationMs = Math.max(0, Date.now() - started);
        let output = Buffer.concat(chunks).toString("utf8");
        if (total >= MAX_CHECK_BYTES) output += "\n… output truncated at 64 KB";
        if (timedOut) output += `\nTimed out after ${CHECK_TIMEOUT_MS / 1000}s`;
        else if (signal && code === null) output += `\nTerminated by signal ${signal}`;
        resolve({ exitCode: code ?? 1, output: output.trimEnd(), durationMs });
      });
    });
}

type Ctx = Omit<CommandContext, "tx">;

function findRepo(
  get: <T>(table: "workspaces", id: string) => T | undefined,
  workspaceId: string,
  repoId: string,
): { ws: Workspace; repo: Repo } {
  const ws = get<Workspace>("workspaces", workspaceId);
  if (!ws) throw new Error(`unknown workspace: ${workspaceId}`);
  const repo = ws.repos.find((r) => r.id === repoId);
  if (!repo) throw new Error(`unknown repo in ${workspaceId}: ${repoId}`);
  return { ws, repo };
}

function isGithubRepo(repo: Repo): boolean {
  return !repo.id.startsWith("local/") && repo.id.includes("/");
}

async function assertCleanTrackedWorktree(repo: Repo): Promise<void> {
  const dirty = await git(repo.path, "status", "--porcelain", "--untracked-files=no");
  if (dirty.length > 0) throw new Error(`${repo.id} has uncommitted changes`);
}

async function cleanupBranch(gh: GitHub, repo: Repo, branch: string): Promise<string[]> {
  const failed: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch { failed.push(what); }
  };
  const wt = (await listWorktrees(repo.path).catch(() => [])).find((w) => w.branch === branch && w.path !== repo.path);
  if (wt) await attempt("worktree", () => git(repo.path, "worktree", "remove", "--force", wt.path));
  const head = await git(repo.path, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "");
  if (head !== branch) await attempt("local branch", () => git(repo.path, "branch", "-D", branch));
  if (isGithubRepo(repo)) await attempt("GitHub branch", () => gh.deleteBranch(repo.id, branch));
  return failed;
}

function emitState(tx: Tx, ctx: Ctx, entity: EntityName, id: string, value: unknown): void {
  tx.afterCommit(() => ctx.bus.emit("state", { entity, id, value }));
}

export interface RepoAndPrHandlerDeps {
  gh: GitHub;
  repos?: RepoReader;
  clock?: Clock;
  runShell?: ShellRunner;
}

export function createRepoAndPrHandlers(deps: RepoAndPrHandlerDeps): CommandHandler<CommandName, never>[] {
  const { gh, repos } = deps;
  const clock = deps.clock ?? systemClock;
  const runShell = deps.runShell ?? spawnShellRunner();

  const refreshOverview = async (workspace: string, repo: string): Promise<RepoOverview | undefined> => {
    if (!repos) return undefined;
    repos.clear();
    return repos.overview({ workspace, repo, fresh: true }).catch(() => undefined);
  };

  const fetchRepo: CommandHandler<"repo.fetch", RepoOverview | undefined> = {
    cmd: "repo.fetch",
    async prepare(args: CommandArgs<"repo.fetch">, ctx) {
      const { ws, repo } = findRepo((t, id) => ctx.store.get(t, id), args.workspace, args.repo);
      if (!(await hasRemote(repo.path))) throw new Error(`${repo.id} has no git remote`);
      await git(repo.path, "fetch", "--prune");
      return refreshOverview(ws.id, repo.id);
    },
    apply(tx, args, overview, ctx) {
      if (overview) emitState(tx, ctx, "repo_overview", `${args.workspace}|${args.repo}`, overview);
      return {
        ok: true,
        fetched: true,
        ...(overview ? { branch: overview.status.branch, ahead: overview.status.ahead, behind: overview.status.behind } : {}),
      };
    },
  };

  const pullRepo: CommandHandler<"repo.pull", RepoOverview | undefined> = {
    cmd: "repo.pull",
    async prepare(args: CommandArgs<"repo.pull">, ctx) {
      const { ws, repo } = findRepo((t, id) => ctx.store.get(t, id), args.workspace, args.repo);
      if (!(await hasRemote(repo.path))) throw new Error(`${repo.id} has no git remote`);
      await assertCleanTrackedWorktree(repo);
      await git(repo.path, "pull", "--ff-only");
      return refreshOverview(ws.id, repo.id);
    },
    apply(tx, args, overview, ctx) {
      if (overview) emitState(tx, ctx, "repo_overview", `${args.workspace}|${args.repo}`, overview);
      return {
        ok: true,
        pulled: true,
        ...(overview ? { branch: overview.status.branch, ahead: overview.status.ahead, behind: overview.status.behind } : {}),
      };
    },
  };

  const checkoutBranch: CommandHandler<"repo.checkout", { branch: string; overview?: RepoOverview }> = {
    cmd: "repo.checkout",
    async prepare(args: CommandArgs<"repo.checkout">, ctx) {
      const { ws, repo } = findRepo((t, id) => ctx.store.get(t, id), args.workspace, args.repo);
      const branch = args.branch.trim();
      if (!branch) throw new Error("branch cannot be empty");
      await assertCleanTrackedWorktree(repo);
      await git(repo.path, "checkout", branch);
      const overview = await refreshOverview(ws.id, repo.id);
      return { branch: overview?.status.branch ?? branch, ...(overview ? { overview } : {}) };
    },
    apply(tx, args, p, ctx) {
      if (p.overview) emitState(tx, ctx, "repo_overview", `${args.workspace}|${args.repo}`, p.overview);
      return { ok: true, branch: p.branch };
    },
  };

  const runCheck: CommandHandler<"repo.run_check", RepoCheckResult> = {
    cmd: "repo.run_check",
    async prepare(args: CommandArgs<"repo.run_check">, ctx) {
      const { ws, repo } = findRepo((t, id) => ctx.store.get(t, id), args.workspace, args.repo);
      const command = repo.check?.trim();
      if (!command) throw new Error(`no test command set for ${repo.id}`);
      const res = await runShell(command, repo.path);
      return {
        workspace: ws.id,
        repo: repo.id,
        command,
        ok: res.exitCode === 0,
        exit_code: res.exitCode,
        duration_ms: res.durationMs,
        output: res.output,
        ran_at: clock.now().toISOString(),
      };
    },
    apply(tx, args, result, ctx) {
      emitState(tx, ctx, "repo_check", `${args.workspace}|${args.repo}`, result);
      return result;
    },
  };

  interface MergePrepared {
    method: MergeMethod;
    cleanup?: string[];
    overview?: RepoOverview;
    pr?: GhPrDetail;
  }

  const mergePr: CommandHandler<"pr.merge", MergePrepared> = {
    cmd: "pr.merge",
    async prepare(args: CommandArgs<"pr.merge">, ctx) {
      const { ws, repo } = findRepo((t, id) => ctx.store.get(t, id), args.workspace, args.repo);
      if (!isGithubRepo(repo)) throw new Error(`${repo.id} is not connected to GitHub`);
      const detail = await gh.prDetail(repo.id, args.number);
      if (detail.state !== "open") throw new Error(`PR #${args.number} is ${detail.state}, not open`);
      const settings = ctx.store.get<Settings>("settings", SETTINGS_ID);
      const method = args.method ?? settings?.merge_method ?? (await gh.defaultMergeMethod(repo.id));
      await gh.mergePr(repo.id, args.number, method);
      const shouldDelete = args.delete_branch ?? settings?.delete_branch !== false;
      const cleanup = shouldDelete ? await cleanupBranch(gh, repo, detail.branch) : undefined;
      const overview = await refreshOverview(ws.id, repo.id);
      const pr = repos ? await repos.view({ workspace: ws.id, repo: repo.id, number: args.number, fresh: true }).catch(() => undefined) : undefined;
      return { method, ...(cleanup ? { cleanup } : {}), ...(overview ? { overview } : {}), ...(pr ? { pr } : {}) };
    },
    apply(tx, args, p, ctx) {
      if (p.overview) emitState(tx, ctx, "repo_overview", `${args.workspace}|${args.repo}`, p.overview);
      if (p.pr) emitState(tx, ctx, "gh_pr", `${args.workspace}|${args.repo}|${args.number}`, p.pr);
      return {
        merged: true,
        number: args.number,
        method: p.method,
        ...(p.cleanup ? { branch_deleted: p.cleanup.length === 0, kept: p.cleanup } : {}),
      };
    },
  };

  const closePr: CommandHandler<"pr.close", { cleanup?: string[]; overview?: RepoOverview; pr?: GhPrDetail }> = {
    cmd: "pr.close",
    async prepare(args: CommandArgs<"pr.close">, ctx) {
      const { ws, repo } = findRepo((t, id) => ctx.store.get(t, id), args.workspace, args.repo);
      if (!isGithubRepo(repo)) throw new Error(`${repo.id} is not connected to GitHub`);
      const detail = await gh.prDetail(repo.id, args.number);
      if (detail.state !== "open") throw new Error(`PR #${args.number} is ${detail.state}, not open`);
      await gh.closePr(repo.id, args.number);
      const cleanup = args.delete_branch ? await cleanupBranch(gh, repo, detail.branch) : undefined;
      const overview = await refreshOverview(ws.id, repo.id);
      const pr = repos ? await repos.view({ workspace: ws.id, repo: repo.id, number: args.number, fresh: true }).catch(() => undefined) : undefined;
      return { ...(cleanup ? { cleanup } : {}), ...(overview ? { overview } : {}), ...(pr ? { pr } : {}) };
    },
    apply(tx, args, p, ctx) {
      if (p.overview) emitState(tx, ctx, "repo_overview", `${args.workspace}|${args.repo}`, p.overview);
      if (p.pr) emitState(tx, ctx, "gh_pr", `${args.workspace}|${args.repo}|${args.number}`, p.pr);
      return {
        closed: true,
        number: args.number,
        ...(p.cleanup ? { branch_deleted: p.cleanup.length === 0, kept: p.cleanup } : {}),
      };
    },
  };

  return [fetchRepo, pullRepo, checkoutBranch, runCheck, mergePr, closePr] as unknown as CommandHandler<CommandName, never>[];
}

export interface HandoffHandlerDeps {
  /** A run of a thread in the workspace is `queued` or `running`. */
  runActive(workspace: string): boolean;
  machine(): { id: string; name: string };
  clock?: Clock;
  /** Test override of the 50 MB file limit. */
  maxFileBytes?: number;
}

/** `handoff.save` and `handoff.receive`. The git work runs in `prepare`; `apply` answers and emits `workspace_status`. */
export function createHandoffHandlers(deps: HandoffHandlerDeps): CommandHandler<CommandName, never>[] {
  const clock = deps.clock ?? systemClock;
  // One handover action per workspace at a time.
  const tails = new Map<string, Promise<unknown>>();
  const serial = <T>(workspace: string, fn: () => Promise<T>): Promise<T> => {
    const run = (tails.get(workspace) ?? Promise.resolve()).catch(() => undefined).then(fn);
    tails.set(workspace, run);
    return run.finally(() => {
      if (tails.get(workspace) === run) tails.delete(workspace);
    });
  };
  const wsOf = (ctx: Ctx, id: string): Workspace => {
    const ws = ctx.store.get<Workspace>("workspaces", id);
    if (!ws) throw new HandoffError("unknown_workspace", id);
    return ws;
  };
  const envOf = (ctx: Ctx): HandoffEnv => ({
    dataDir: ctx.store.dataDir, machine: deps.machine(), clock,
    ...(deps.maxFileBytes ? { maxFileBytes: deps.maxFileBytes } : {}),
  });
  /** Errors leave the daemon redacted and on one line. */
  const scrubbed = async <T>(ctx: Ctx, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      const text = ctx.store.scrub(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim();
      throw new Error(text);
    }
  };

  const save: CommandHandler<"handoff.save", HandoffSaved> = {
    cmd: "handoff.save",
    prepare: (args: CommandArgs<"handoff.save">, ctx) =>
      scrubbed(ctx, () => serial(args.workspace, () => saveHandoff({ ...envOf(ctx), runActive: deps.runActive }, wsOf(ctx, args.workspace), args.repos))),
    apply: (_tx, _args, handoff) => ({ handoff }),
  };

  const receive: CommandHandler<"handoff.receive", { result: HandoffReceiveResult; status?: WorkspaceStatus }> = {
    cmd: "handoff.receive",
    prepare: (args: CommandArgs<"handoff.receive">, ctx) =>
      scrubbed(ctx, () => serial(args.workspace, async () => {
        const ws = wsOf(ctx, args.workspace);
        const result = await receiveHandoff({ ...envOf(ctx), runActive: deps.runActive }, ws, {
          branch: args.branch, repos: args.repos, ...(args.save_local ? { save_local: true } : {}),
        });
        return result.received ? { result, status: await readWorkspaceStatus(ws, clock) } : { result };
      })),
    apply(tx, args, p, ctx) {
      if (p.status) emitState(tx, ctx, "workspace_status", args.workspace, p.status);
      return p.result;
    },
  };

  return [save, receive] as unknown as CommandHandler<CommandName, never>[];
}
