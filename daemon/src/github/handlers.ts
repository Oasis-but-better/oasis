// Command handlers: pr.merge, pr.close, pr.diff (read). Side effects on GitHub and git happen in
// `prepare` (async, outside the transaction); `apply` only writes state and the user_action event.

import type { CommandArgs, CommandName, FileChange, MergeMethod, PullRequest, Repo, Settings, Task, Workspace } from "../contract/index.ts";
import type { CommandContext, CommandHandler } from "../core/index.ts";
import type { Tx } from "../store/index.ts";
import type { GitHub } from "./gh.ts";
import { autoRebase, type RebaseResult } from "./rebase.ts";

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
}

export function createPrHandlers(deps: { gh: GitHub; onRebaseConflict?: (r: RebaseResult) => void }): CommandHandler<CommandName, never>[] {
  const { gh } = deps;

  const merge: CommandHandler<"pr.merge", MergePrepared> = {
    cmd: "pr.merge",
    async prepare(args: CommandArgs<"pr.merge">, ctx) {
      const { pr, ws, repo } = lookup((t, id) => ctx.store.get(t, id), args.pr);
      if (pr.state !== "open") throw new Error(`pr ${pr.id} is ${pr.state}, not open`);
      const settings = ctx.store.get<Settings>("settings", SETTINGS_ID);
      const method = args.method ?? settings?.merge_method ?? (await gh.defaultMergeMethod(repo.id));
      await gh.mergePr(repo.id, prNumber(pr), method);
      let rebased: RebaseResult[] = [];
      if (settings?.auto_rebase !== false) {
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
      return { method, explicit: args.method !== undefined, rebased };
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
        type: "user_action", action: "merge_pr", pr: pr.id, source: "ios",
        ...(p.explicit ? { method: p.method } : {}),
        ...(pr.repo ? { repo: pr.repo } : {}),
      });
      emitState(tx, ctx, "pr", String(pr.id), merged);
      if (nextTask) emitState(tx, ctx, "task", String(nextTask.id), nextTask);
      return { merged: true, method: p.method, rebased: p.rebased };
    },
  };

  const close: CommandHandler<"pr.close", undefined> = {
    cmd: "pr.close",
    async prepare(args: CommandArgs<"pr.close">, ctx) {
      const { pr, repo } = lookup((t, id) => ctx.store.get(t, id), args.pr);
      if (pr.state !== "open") throw new Error(`pr ${pr.id} is ${pr.state}, not open`);
      await gh.closePr(repo.id, prNumber(pr));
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
        type: "user_action", action: "close_pr", pr: pr.id, source: "ios", ...(pr.repo ? { repo: pr.repo } : {}),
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
