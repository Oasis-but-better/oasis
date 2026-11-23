// Command handlers: pr.merge, pr.close, pr.diff (read). Side effects on GitHub and git happen in
// `prepare` (async, outside the transaction); `apply` only writes state and the user_action event.

import type { CommandArgs, CommandName, FileChange, MergeMethod, PullRequest, Repo, Settings, Task, Workspace } from "../contract/index.ts";
import type { CommandContext, CommandHandler } from "../core/index.ts";
import type { Tx } from "../store/index.ts";
import { type GitHub, parseDiff } from "./gh.ts";
import { autoRebase, type RebaseResult } from "./rebase.ts";
import { git, listWorktrees } from "./git.ts";

/**
 * A repo with no remote ends at a reviewed branch, not a GitHub PR (`pr.number` unset). Merging it merges the branch
 * into the default branch of the local checkout, which must be on that branch and clean.
 */
async function mergeLocal(repo: Repo, pr: PullRequest, method: MergeMethod): Promise<void> {
  const head = await git(repo.path, "rev-parse", "--abbrev-ref", "HEAD");
  if (head !== repo.default_branch) throw new Error(`${repo.path} is on ${head}; check out ${repo.default_branch} to merge`);
  if ((await git(repo.path, "status", "--porcelain", "--untracked-files=no")).length > 0) throw new Error(`${repo.path} has uncommitted changes`);
  if (method === "squash") {
    await git(repo.path, "merge", "--squash", pr.branch);
    await git(repo.path, "commit", "-m", pr.title);
  } else if (method === "rebase") {
    await git(repo.path, "merge", "--ff-only", pr.branch);
  } else {
    await git(repo.path, "merge", "--no-ff", "-m", `Merge ${pr.branch}: ${pr.title}`, pr.branch);
  }
}

/**
 * Removes a finished PR's worktree and branch: the worktree, the local branch, and the branch on GitHub.
 * Runs after the merge or close happened, so it never throws; it returns what it could not remove.
 */
async function cleanupBranch(gh: GitHub, repo: Repo, pr: PullRequest): Promise<string[]> {
  const failed: string[] = [];
  const attempt = async (what: string, fn: () => Promise<unknown>) => {
    try { await fn(); } catch { failed.push(what); }
  };
  const wt = (await listWorktrees(repo.path).catch(() => [])).find((w) => w.branch === pr.branch && w.path !== repo.path);
  if (wt) await attempt("worktree", () => git(repo.path, "worktree", "remove", "--force", wt.path));
  const head = await git(repo.path, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "");
  if (head !== pr.branch) await attempt("local branch", () => git(repo.path, "branch", "-D", pr.branch));
  if (pr.number !== undefined) await attempt("GitHub branch", () => gh.deleteBranch(repo.id, pr.branch));
  return failed;
}

type Ctx = Omit<CommandContext, "tx">;

/** Settings row id. `auto_rebase` is on when the row or field is absent. */
export const SETTINGS_ID = "global";

export function prNumber(pr: PullRequest): number {
  return pr.number ?? pr.id;
}

function lookup(get: <T>(table: "prs" | "workspaces", id: string) => T | undefined, prId: number) {
  const pr = get<PullRequest>("prs", String(prId));
  if (!pr) throw new Error(`unknown pr: ${prId}`);
  const ws = get<Workspace>("workspaces", pr.workspace);
  if (!ws) throw new Error(`unknown workspace: ${pr.workspace}`);
  const repo: Repo | undefined = pr.repo ? ws.repos.find((r) => r.id === pr.repo) : ws.repos[0];
  if (!repo) throw new Error(`pr ${prId} has no repo in workspace ${ws.id}`);
  return { pr, ws, repo };
}

/** Frames go out only after the transaction commits. */
function emitState(tx: Tx, ctx: Ctx, entity: "pr" | "task" | "pr_diff", id: string, value: unknown): void {
  tx.afterCommit(() => ctx.bus.emit("state", { entity, id, value }));
}

interface MergePrepared {
  method: MergeMethod;
  explicit: boolean;
  rebased: RebaseResult[];
  /** Set when the branch was cleaned up: what could not be removed (empty when all went). */
  cleanup?: string[];
}

export function createPrHandlers(deps: { gh: GitHub; onRebaseConflict?: (r: RebaseResult) => void }): CommandHandler<CommandName, never>[] {
  const { gh } = deps;

  const merge: CommandHandler<"pr.merge", MergePrepared> = {
    cmd: "pr.merge",
    async prepare(args: CommandArgs<"pr.merge">, ctx) {
      const { pr, ws, repo } = lookup((t, id) => ctx.store.get(t, id), args.pr);
      if (pr.state !== "open") throw new Error(`pr ${pr.id} is ${pr.state}, not open`);
      const settings = ctx.store.get<Settings>("settings", SETTINGS_ID);
      const local = pr.number === undefined;
      const method = args.method ?? settings?.merge_method ?? (local ? "squash" : await gh.defaultMergeMethod(repo.id));
      if (local) await mergeLocal(repo, pr, method);
      else await gh.mergePr(repo.id, prNumber(pr), method);
      let rebased: RebaseResult[] = [];
      if (settings?.auto_rebase !== false && !local) { // a local repo has no origin to rebase onto
        // The merge already happened: nothing below may fail the command.
        const targets = ctx.store
          .list<PullRequest>("prs", ws.id)
          .filter((o) => o.id !== pr.id && o.state === "open" && (o.repo ?? ws.repos[0]?.id) === repo.id)
          .map((o) => ({ pr: o.id, task: o.task, branch: o.branch }));
        try {
          rebased = await autoRebase(repo.path, repo.default_branch, targets, deps.onRebaseConflict);
        } catch (e) {
          const detail = `rebase failed: ${e instanceof Error ? e.message : String(e)}`;
          rebased = targets.map((t) => ({ ...t, status: "skipped" as const, detail }));
        }
      }
      // The worktree goes after the rebase, which may still need the repo's other worktrees.
      const cleanup = settings?.delete_branch !== false ? await cleanupBranch(gh, repo, pr) : undefined;
      return { method, explicit: args.method !== undefined, rebased, ...(cleanup ? { cleanup } : {}) };
    },
    apply(tx: Tx, args, p, ctx) {
      const pr = tx.get<PullRequest>("prs", String(args.pr));
      if (!pr) throw new Error(`unknown pr: ${args.pr}`);
      const merged: PullRequest = { ...pr, state: "merged" };
      tx.upsert("prs", String(pr.id), merged, pr.workspace);
      const task = tx.get<Task>("tasks", String(pr.task));
      let nextTask: Task | undefined;
      if (task) {
        nextTask = { ...task, status: { kind: "merged", pr: pr.id } };
        tx.upsert("tasks", String(task.id), nextTask, task.workspace);
      }
      tx.appendEvent(`agent:${pr.workspace}`, {
        type: "user_action", action: "merge_pr", pr: pr.id, ...(pr.number ? { pr_number: pr.number } : {}), source: ctx.source ?? "ios",
        ...(p.explicit ? { method: p.method } : {}),
        ...(pr.repo ? { repo: pr.repo } : {}),
      });
      emitState(tx, ctx, "pr", String(pr.id), merged);
      if (nextTask) emitState(tx, ctx, "task", String(nextTask.id), nextTask);
      return { merged: true, method: p.method, rebased: p.rebased, ...(p.cleanup ? { branch_deleted: p.cleanup.length === 0, kept: p.cleanup } : {}) };
    },
  };

  const close: CommandHandler<"pr.close", undefined> = {
    cmd: "pr.close",
    async prepare(args: CommandArgs<"pr.close">, ctx) {
      const { pr, repo } = lookup((t, id) => ctx.store.get(t, id), args.pr);
      if (pr.state !== "open") throw new Error(`pr ${pr.id} is ${pr.state}, not open`);
      if (pr.number !== undefined) await gh.closePr(repo.id, pr.number); // a local reviewed branch has nothing to close on GitHub
      if (args.delete_branch) await cleanupBranch(gh, repo, pr);
    },
    apply(tx, args, _p, ctx) {
      const pr = tx.get<PullRequest>("prs", String(args.pr));
      if (!pr) throw new Error(`unknown pr: ${args.pr}`);
      const closed: PullRequest = { ...pr, state: "closed" };
      tx.upsert("prs", String(pr.id), closed, pr.workspace);
      // The branch is kept; the task ends as stopped (workers.md).
      const task = tx.get<Task>("tasks", String(pr.task));
      let nextTask: Task | undefined;
      if (task) {
        nextTask = { ...task, status: { kind: "stopped" } };
        tx.upsert("tasks", String(task.id), nextTask, task.workspace);
      }
      tx.appendEvent(`agent:${pr.workspace}`, {
        type: "user_action", action: "close_pr", pr: pr.id, ...(pr.number ? { pr_number: pr.number } : {}), source: ctx.source ?? "ios", ...(pr.repo ? { repo: pr.repo } : {}),
      });
      emitState(tx, ctx, "pr", String(pr.id), closed);
      if (nextTask) emitState(tx, ctx, "task", String(nextTask.id), nextTask);
      return { closed: true };
    },
  };

  const diff: CommandHandler<"pr.diff", FileChange[]> = {
    cmd: "pr.diff",
    async prepare(args: CommandArgs<"pr.diff">, ctx) {
      const { pr, repo } = lookup((t, id) => ctx.store.get(t, id), args.pr);
      if (pr.number === undefined) {
        // A local reviewed branch: the diff against its base, from git.
        const base = pr.base ?? repo.default_branch;
        return parseDiff(await git(repo.path, "diff", `${base}...${pr.branch}`));
      }
      return gh.diffPr(repo.id, prNumber(pr));
    },
    apply(tx, args, files, ctx) {
      // A read: nothing is stored. The reply is a state frame.
      const value = { pr: args.pr, files };
      emitState(tx, ctx, "pr_diff", String(args.pr), value);
      return { files: files.length };
    },
  };

  return [merge, close, diff] as unknown as CommandHandler<CommandName, never>[];
}
