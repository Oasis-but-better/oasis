// After a merge, other open task branches in the same repo rebase onto the new default branch.

import { git, listWorktrees } from "./git.ts";

export interface RebaseTarget {
  pr: number;
  task: number;
  branch: string;
}

export interface RebaseResult extends RebaseTarget {
  status: "rebased" | "conflict" | "skipped";
  detail?: string;
}

/**
 * Fetch, then rebase each branch inside its worktree and push it with `--force-with-lease`.
 * A conflict aborts the rebase (the branch stays as it was) and is reported so the task
 * can go back to its worker. A branch with no worktree, or a dirty one (a worker is writing), is skipped.
 */
export async function autoRebase(repoPath: string, defaultBranch: string, targets: RebaseTarget[]): Promise<RebaseResult[]> {
  if (targets.length === 0) return [];
  await git(repoPath, "fetch", "origin");
  const trees = await listWorktrees(repoPath);
  const out: RebaseResult[] = [];
  for (const t of targets) {
    const tree = trees.find((w) => w.branch === t.branch);
    if (!tree) {
      out.push({ ...t, status: "skipped", detail: "no worktree for the branch" });
      continue;
    }
    if ((await git(tree.path, "status", "--porcelain")).length > 0) {
      out.push({ ...t, status: "skipped", detail: "worktree has uncommitted changes" });
      continue;
    }
    try {
      await git(tree.path, "rebase", `origin/${defaultBranch}`);
    } catch (e) {
      await git(tree.path, "rebase", "--abort").catch(() => undefined);
      // TODO(stream E): a conflict should send this task back to its worker; for now it only shows in the result.
      out.push({ ...t, status: "conflict", detail: e instanceof Error ? e.message : String(e) });
      continue;
    }
    try {
      await git(tree.path, "push", "--force-with-lease", "origin", `HEAD:${t.branch}`);
      out.push({ ...t, status: "rebased" });
    } catch (e) {
      out.push({ ...t, status: "skipped", detail: `push failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  return out;
}
