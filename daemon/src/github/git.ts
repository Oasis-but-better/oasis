// Local git helpers. Real `git` always; tests use real temp repos.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { execRunner } from "./exec.ts";

const run = execRunner("git");

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run(args, { cwd })).stdout.trim();
}

export function isRepo(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

/** "owner/name" from the origin remote, or null (no remote, or not a GitHub-shaped URL). */
export async function originSlug(dir: string): Promise<string | null> {
  try {
    const url = await git(dir, "remote", "get-url", "origin");
    const m = /([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/.exec(url);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

export async function hasRemote(dir: string): Promise<boolean> {
  return (await git(dir, "remote")).length > 0;
}

export async function defaultBranch(dir: string): Promise<string> {
  for (const ref of ["refs/remotes/origin/HEAD", "HEAD"]) {
    try {
      const b = await git(dir, "symbolic-ref", "--short", ref);
      if (b) return b.replace(/^origin\//, "");
    } catch {
      /* try next */
    }
  }
  return "main";
}

export interface UnpushedWork {
  repo: string;
  /** Commits on local branches that no remote has. */
  unpushed_commits: number;
  uncommitted_changes: boolean;
  /** Paths of linked worktrees. */
  open_worktrees: string[];
}

export function hasUnpushedWork(w: UnpushedWork): boolean {
  return w.unpushed_commits > 0 || w.uncommitted_changes || w.open_worktrees.length > 0;
}

export async function listWorktrees(dir: string): Promise<{ path: string; branch: string | null }[]> {
  const out = await git(dir, "worktree", "list", "--porcelain");
  const list: { path: string; branch: string | null }[] = [];
  for (const block of out.split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path) continue;
    list.push({ path, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null });
  }
  return list;
}

export async function checkUnpushedWork(dir: string, repoId: string): Promise<UnpushedWork> {
  if (!isRepo(dir)) return { repo: repoId, unpushed_commits: 0, uncommitted_changes: false, open_worktrees: [] };
  const count = await git(dir, "rev-list", "--branches", "--not", "--remotes", "--count");
  const status = await git(dir, "status", "--porcelain");
  const trees = (await listWorktrees(dir)).slice(1).map((t) => t.path);
  return {
    repo: repoId,
    unpushed_commits: Number(count) || 0,
    uncommitted_changes: status.length > 0,
    open_worktrees: trees,
  };
}
