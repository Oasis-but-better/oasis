// Safe post-merge cleanup shared by `pr.merge` and the GitHub watcher.
// Never uses `worktree remove --force` on dirty trees and never deletes a branch with unmerged local commits.

import { realpathSync } from "node:fs";
import type { PostMergeReport, Repo } from "../contract/index.ts";
import type { Clock } from "../core/index.ts";
import { systemClock } from "../core/index.ts";
import type { GitHub } from "./gh.ts";
import { git, hasRemote, listWorktrees } from "./git.ts";

export interface PostMergeOptions {
  repo: Repo;
  prNumber: number;
  branch: string;
  /** PR head commit SHA (`headRefOid` / `head.sha`), used to prove squash/rebase merges have no extra local commits. */
  headSha?: string;
  gh?: GitHub;
  /** Whether to also delete the remote branch on GitHub (`pr.merge` sets this from settings). */
  deleteRemote?: boolean;
  /** True when `repo.path` is the configured skills repo (`~/skills`). */
  isSkillsRepo?: boolean;
  /** Runs `oasis skills` linking after fast-forwarding the skills repo. */
  skillsSync?: () => Promise<{ ok: boolean; error?: string }>;
  clock?: Clock;
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

export function isGithubRepo(repo: Repo): boolean {
  return !repo.id.startsWith("local/") && repo.id.includes("/");
}

async function isWorktreeClean(dir: string): Promise<boolean> {
  const status = await git(dir, "status", "--porcelain", "--untracked-files=all");
  return status.trim().length === 0;
}

async function resolveBranchTip(dir: string, branch: string): Promise<string | null> {
  try {
    const sha = await git(dir, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
    return sha || null;
  } catch {
    return null;
  }
}

async function isAncestor(dir: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(dir, "merge-base", "--is-ancestor", ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

async function checkBranchSafeToDelete(
  dir: string,
  localTip: string,
  defaultBranch: string,
  hasOrigin: boolean,
  headSha?: string,
): Promise<{ safe: true } | { safe: false; reason: string }> {
  const defaultRef = hasOrigin ? `origin/${defaultBranch}` : `refs/heads/${defaultBranch}`;
  if (await isAncestor(dir, localTip, defaultRef)) return { safe: true };
  if (hasOrigin && (await isAncestor(dir, localTip, `refs/heads/${defaultBranch}`))) return { safe: true };
  if (headSha) {
    if (localTip === headSha) return { safe: true };
    if (await isAncestor(dir, localTip, headSha)) return { safe: true };
    return { safe: false, reason: "local branch has unique unmerged commits" };
  }
  return { safe: false, reason: "local branch is not reachable from default branch and PR head SHA is unknown" };
}

export async function postMergeCleanup(opts: PostMergeOptions): Promise<PostMergeReport> {
  const { repo, prNumber, branch, headSha, gh, deleteRemote, isSkillsRepo, skillsSync } = opts;
  const clock = opts.clock ?? systemClock;
  const defaultBranch = repo.default_branch || "main";
  const removed: string[] = [];
  const kept: { item: string; reason: string }[] = [];
  let defaultUpdated = false;
  let skillsSynced: boolean | undefined;

  const remote = await hasRemote(repo.path).catch(() => false);
  if (remote) {
    try {
      await git(repo.path, "fetch", "--prune");
    } catch (e) {
      kept.push({ item: `fetch ${repo.id}`, reason: e instanceof Error ? e.message : String(e) });
    }
  }

  const localTip = await resolveBranchTip(repo.path, branch);
  let branchBlocked = false;

  if (localTip && branch !== defaultBranch) {
    const safety = await checkBranchSafeToDelete(repo.path, localTip, defaultBranch, remote, headSha);
    const worktrees = await listWorktrees(repo.path).catch(() => []);
    const linked = worktrees.filter((w) => !samePath(w.path, repo.path) && w.branch === branch);

    for (const wt of linked) {
      const clean = await isWorktreeClean(wt.path).catch(() => false);
      if (!clean) {
        kept.push({ item: `worktree ${wt.path}`, reason: "uncommitted changes" });
        branchBlocked = true;
        continue;
      }
      if (!safety.safe) {
        kept.push({ item: `worktree ${wt.path}`, reason: safety.reason });
        branchBlocked = true;
        continue;
      }
      try {
        await git(repo.path, "worktree", "remove", wt.path);
        removed.push(`worktree ${wt.path}`);
      } catch (e) {
        kept.push({ item: `worktree ${wt.path}`, reason: e instanceof Error ? e.message : String(e) });
        branchBlocked = true;
      }
    }

    const mainHead = await git(repo.path, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "");
    if (mainHead === branch) {
      if (!safety.safe) {
        kept.push({ item: `branch ${branch}`, reason: safety.reason });
        branchBlocked = true;
      } else if (!(await isWorktreeClean(repo.path).catch(() => false))) {
        kept.push({ item: `branch ${branch}`, reason: "main checkout has uncommitted changes" });
        branchBlocked = true;
      } else {
        try {
          await git(repo.path, "checkout", defaultBranch);
        } catch (e) {
          kept.push({ item: `branch ${branch}`, reason: `failed to switch main checkout to ${defaultBranch}: ${e instanceof Error ? e.message : String(e)}` });
          branchBlocked = true;
        }
      }
    }

    if (!branchBlocked) {
      if (!safety.safe) {
        kept.push({ item: `branch ${branch}`, reason: safety.reason });
      } else {
        try {
          await git(repo.path, "branch", "-D", branch);
          removed.push(`branch ${branch}`);
        } catch (e) {
          kept.push({ item: `branch ${branch}`, reason: e instanceof Error ? e.message : String(e) });
        }
      }
    }
  }

  if (remote) {
    const mainHeadNow = await git(repo.path, "rev-parse", "--abbrev-ref", "HEAD").catch(() => "");
    if (mainHeadNow === defaultBranch) {
      if (await isWorktreeClean(repo.path).catch(() => false)) {
        try {
          await git(repo.path, "pull", "--ff-only");
          defaultUpdated = true;
        } catch (e) {
          kept.push({ item: `branch ${defaultBranch}`, reason: e instanceof Error ? e.message : String(e) });
        }
      } else {
        kept.push({ item: `branch ${defaultBranch}`, reason: "main checkout has uncommitted changes" });
      }
    } else {
      const worktreesNow = await listWorktrees(repo.path).catch(() => []);
      if (worktreesNow.some((w) => !samePath(w.path, repo.path) && w.branch === defaultBranch)) {
        kept.push({ item: `branch ${defaultBranch}`, reason: "checked out in another worktree" });
      } else {
        try {
          await git(repo.path, "fetch", "origin", `${defaultBranch}:${defaultBranch}`);
          defaultUpdated = true;
        } catch (e) {
          kept.push({ item: `branch ${defaultBranch}`, reason: e instanceof Error ? e.message : String(e) });
        }
      }
    }
  }

  if (deleteRemote && gh && isGithubRepo(repo)) {
    try {
      await gh.deleteBranch(repo.id, branch);
      removed.push(`remote branch ${branch}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/reference does not exist|404|422/i.test(msg)) {
        kept.push({ item: `remote branch ${branch}`, reason: msg });
      }
    }
  }

  if (isSkillsRepo && skillsSync) {
    const res = await skillsSync().catch((e) => ({ ok: false, error: e instanceof Error ? e.message : String(e) }));
    skillsSynced = res.ok;
    if (!res.ok) kept.push({ item: "skills link", reason: res.error ?? "skills sync failed" });
  }

  return {
    id: `${repo.workspace}|${repo.id}`,
    workspace: repo.workspace,
    repo: repo.id,
    pr_number: prNumber,
    branch,
    removed,
    kept,
    default_updated: defaultUpdated,
    ...(skillsSynced !== undefined ? { skills_synced: skillsSynced } : {}),
    at: clock.now().toISOString(),
  };
}
