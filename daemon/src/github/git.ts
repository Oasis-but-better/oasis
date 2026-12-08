// Local git helpers. Real `git` always; tests use real temp repos.

import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CommandError, execRunner } from "./exec.ts";

const run = execRunner("git");

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await run(args, { cwd })).stdout.trim();
}

/** `git` with extra environment variables. Output untrimmed: a diff keeps its last newline. */
export async function gitEnv(cwd: string, env: Record<string, string>, ...args: string[]): Promise<string> {
  return (await run(args, { cwd, env })).stdout;
}

/** True when git ignores `rel` (a path that need not exist yet). Exit 1 is "not ignored"; any other failure is rethrown. */
export async function isIgnored(dir: string, rel: string): Promise<boolean> {
  try {
    await git(dir, "check-ignore", "-q", "--", rel);
    return true;
  } catch (e) {
    if (e instanceof CommandError && e.code === 1) return false;
    throw e;
  }
}

/** True when `rel` is in the index. `ls-files --error-unmatch` exits 1 for an untracked path. */
export async function isTracked(dir: string, rel: string): Promise<boolean> {
  try {
    await git(dir, "ls-files", "--error-unmatch", "--", rel);
    return true;
  } catch (e) {
    if (e instanceof CommandError && e.code === 1) return false;
    throw e;
  }
}

/** Adds `/<rel>` to this clone's `info/exclude` (never committed, never `.gitignore`), once. */
export async function excludeLocally(dir: string, rel: string): Promise<void> {
  const file = resolve(dir, await git(dir, "rev-parse", "--git-path", "info/exclude"));
  const entry = `/${rel}`;
  const text = await readFile(file, "utf8").catch(() => "");
  if (text.split("\n").some((l) => l.trim() === entry)) return;
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${entry}\n`);
}

export function isRepo(dir: string): boolean {
  return existsSync(join(dir, ".git"));
}

/** "owner/name" from a named remote, or null (no such remote, or not a GitHub-shaped URL). */
export async function remoteSlug(dir: string, remote: string): Promise<string | null> {
  try {
    const url = await git(dir, "remote", "get-url", remote);
    const m = /([^/:]+)\/([^/:]+?)(?:\.git)?\/?$/.exec(url);
    return m ? `${m[1]}/${m[2]}` : null;
  } catch {
    return null;
  }
}

/** "owner/name" from the origin remote, or null (no remote, or not a GitHub-shaped URL). */
export const originSlug = (dir: string): Promise<string | null> => remoteSlug(dir, "origin");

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
  /** Stash entries. */
  stashes: number;
  /** Commits reachable only from a detached HEAD (no branch, no remote). */
  detached_commits: number;
  /** Gitignored files that look like secrets or local config (.env, keys); build output and dependencies are not counted. */
  ignored_files: boolean;
  /** Paths of linked worktrees. */
  open_worktrees: string[];
}

export function hasUnpushedWork(w: UnpushedWork): boolean {
  return (
    w.unpushed_commits > 0 || w.uncommitted_changes || w.stashes > 0 || w.detached_commits > 0 ||
    w.ignored_files || w.open_worktrees.length > 0
  );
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

const SECRET_LIKE = /(^|\/)([^/]*\.env(\..*)?|.*\.(pem|key|p12|keystore)|\.?secrets?(\..*)?|credentials(\..*)?)$/i;

export async function checkUnpushedWork(dir: string, repoId: string): Promise<UnpushedWork> {
  if (!isRepo(dir)) {
    return { repo: repoId, unpushed_commits: 0, uncommitted_changes: false, stashes: 0, detached_commits: 0, ignored_files: false, open_worktrees: [] };
  }
  const count = await git(dir, "rev-list", "--branches", "--not", "--remotes", "--count");
  const status = await git(dir, "status", "--ignored", "--porcelain");
  const lines = status.split("\n").filter(Boolean);
  const stashes = (await git(dir, "stash", "list")).split("\n").filter(Boolean).length;
  let detached = 0;
  try {
    await git(dir, "symbolic-ref", "-q", "HEAD");
  } catch {
    detached = Number(await git(dir, "rev-list", "HEAD", "--not", "--remotes", "--branches", "--count").catch(() => "0")) || 0;
  }
  const trees = (await listWorktrees(dir)).slice(1).map((t) => t.path);
  return {
    repo: repoId,
    unpushed_commits: Number(count) || 0,
    uncommitted_changes: lines.some((l) => !l.startsWith("!!")),
    stashes,
    detached_commits: detached,
    ignored_files: lines.some((l) => l.startsWith("!!") && SECRET_LIKE.test(l.slice(3).replace(/\/$/, ""))),
    open_worktrees: trees,
  };
}
