// One git worktree per task, through the stream F helpers: `<workspace folder>/.worktrees/task-<n>`,
// branch `task/<n>-<slug>` from the repo's default branch.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultBranch, git, hasRemote, listWorktrees } from "../github/git.ts";

export function taskSlug(title: string): string {
  return title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "task";
}

export function worktreePath(workspaceFolder: string, task: number): string {
  return join(workspaceFolder, ".worktrees", `task-${task}`);
}

export interface Worktree {
  path: string;
  branch: string;
  base: string;
}

/** Creates the worktree and branch, or returns the existing one (a retry after `stuck`). */
const creating = new Map<string, Promise<unknown>>();

/** Git takes locks on the repo; two tasks starting together must not race them, so creation is serial per repo. */
export function createWorktree(i: Parameters<typeof createWorktreeNow>[0]): Promise<Worktree> {
  const prev = creating.get(i.repoPath) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() => createWorktreeNow(i));
  creating.set(i.repoPath, next);
  return next;
}

async function createWorktreeNow(i: {
  repoPath: string;
  workspaceFolder: string;
  task: number;
  title: string;
  /** The repo's default branch name; looked up when absent. */
  defaultBranch?: string;
  /** Branch name to use. Default `task/<n>-<slug>`. */
  branch?: string;
}): Promise<Worktree> {
  const path = worktreePath(i.workspaceFolder, i.task);
  const base = i.defaultBranch ?? (await defaultBranch(i.repoPath));
  const existing = (await listWorktrees(i.repoPath)).find((w) => w.path === path || w.path.endsWith(`/.worktrees/task-${i.task}`));
  if (existing && existsSync(existing.path)) return { path: existing.path, branch: existing.branch ?? `task/${i.task}-${taskSlug(i.title)}`, base };
  const branch = i.branch ?? `task/${i.task}-${taskSlug(i.title)}`;
  let from = base;
  if (await hasRemote(i.repoPath)) {
    await git(i.repoPath, "fetch", "origin").catch(() => undefined);
    const remoteRef = `origin/${base}`;
    if ((await git(i.repoPath, "rev-parse", "--verify", "--quiet", remoteRef).catch(() => "")).length > 0) from = remoteRef;
  }
  // The branch may survive a removed worktree: reuse it.
  const branchExists = (await git(i.repoPath, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).catch(() => "")).length > 0;
  // A branch that exists only on the remote (an open PR to continue): track it instead of starting fresh.
  const remoteBranch = !branchExists && (await git(i.repoPath, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`).catch(() => "")).length > 0;
  if (branchExists) await git(i.repoPath, "worktree", "add", path, branch);
  else if (remoteBranch) await git(i.repoPath, "worktree", "add", "--track", "-b", branch, path, `origin/${branch}`);
  else await git(i.repoPath, "worktree", "add", "-b", branch, path, from);
  return { path, branch, base };
}

/** Stage and commit whatever the worker left. Returns false when there was nothing to commit. */
export async function commitAll(cwd: string, message: string): Promise<boolean> {
  if ((await git(cwd, "status", "--porcelain")).length === 0) return false;
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-m", message);
  return true;
}

/** `git diff <base>...HEAD` for a handoff brief. */
export async function branchDiff(cwd: string, base: string): Promise<string> {
  const ref = (await git(cwd, "rev-parse", "--verify", "--quiet", `origin/${base}`).catch(() => "")).length > 0 ? `origin/${base}` : base;
  return git(cwd, "diff", `${ref}...HEAD`);
}

/** `git diff --numstat <base>...HEAD`: added, removed, path per file. */
export async function branchNumstat(cwd: string, base: string): Promise<string> {
  const ref = (await git(cwd, "rev-parse", "--verify", "--quiet", `origin/${base}`).catch(() => "")).length > 0 ? `origin/${base}` : base;
  return git(cwd, "diff", "--numstat", `${ref}...HEAD`).catch(() => "");
}
