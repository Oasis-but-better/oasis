// Checkpoints (daemon/workers.md, "Checkpoints"): after each worker run, the worktree's whole state, uncommitted
// changes and new files included, is kept as a commit object on a hidden ref `refs/oasis/<scope>/task-<N>/run-<M>`
// (scope: machine id and workspace id, so daemons and workspaces sharing a repo never collide). It is on no branch and is never pushed. Built with a temporary index, so the worktree's own index is not touched.

import { rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { FileChange } from "../contract/index.ts";
import { parseDiff } from "../github/gh.ts";
import { git, gitEnv } from "../github/git.ts";

export const CHECKPOINT_PREFIX = "refs/oasis";

/** Identity for checkpoint commits: they need one even where the user set none. */
const IDENTITY = {
  GIT_AUTHOR_NAME: "Oasis", GIT_AUTHOR_EMAIL: "oasis@localhost", GIT_COMMITTER_NAME: "Oasis", GIT_COMMITTER_EMAIL: "oasis@localhost",
};

/** A ref path part: machine and workspace ids are free text. */
const part = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_") || "_";

/** The ref namespace of one daemon's workspace: `<machine>/<workspace>`. Empty = no namespace (tests). */
export const checkpointScope = (machine: string, workspace: string): string => `${part(machine)}/${part(workspace)}`;

/** `refs/oasis/<scope>/` (all of a workspace's refs), or `refs/oasis/` when there is no scope. */
export const scopePrefix = (scope = ""): string => (scope ? `${CHECKPOINT_PREFIX}/${scope}/` : `${CHECKPOINT_PREFIX}/`);

export const taskPrefix = (task: number, scope = ""): string => `${scopePrefix(scope)}task-${task}`;

export const runRef = (task: number, run: number, scope = ""): string => `${taskPrefix(task, scope)}/run-${run}`;

export interface Checkpoint {
  run: number;
  ref: string;
  commit: string;
  /** HEAD of the branch when the checkpoint was taken. */
  parent: string;
}

/** Run numbers of the task's checkpoints, oldest first. */
export async function listCheckpoints(cwd: string, task: number, scope = ""): Promise<Checkpoint[]> {
  const out = await git(cwd, "for-each-ref", "--format=%(refname) %(objectname)", `${taskPrefix(task, scope)}/`).catch(() => "");
  const rows: Checkpoint[] = [];
  for (const line of out.split("\n")) {
    const [ref, commit] = line.trim().split(" ");
    const m = ref ? /\/run-(\d+)$/.exec(ref) : null;
    if (!m || !ref || !commit) continue;
    const parent = (await git(cwd, "rev-parse", `${commit}^`).catch(() => "")) || commit;
    rows.push({ run: Number(m[1]), ref, commit, parent });
  }
  return rows.sort((a, b) => a.run - b.run);
}

/** The worktree's state as a commit on no branch (parent: HEAD). Returns its id. */
export async function snapshotTree(cwd: string, message: string): Promise<{ commit: string; parent: string }> {
  const gitDir = await git(cwd, "rev-parse", "--git-dir");
  const index = join(isAbsolute(gitDir) ? gitDir : join(cwd, gitDir), "oasis-checkpoint.index");
  const env = { GIT_INDEX_FILE: index, ...IDENTITY };
  try {
    const parent = (await gitEnv(cwd, env, "rev-parse", "HEAD")).trim();
    await gitEnv(cwd, env, "read-tree", "HEAD");
    await gitEnv(cwd, env, "add", "-A");
    const tree = (await gitEnv(cwd, env, "write-tree")).trim();
    const commit = (await gitEnv(cwd, env, "commit-tree", tree, "-p", parent, "-m", message)).trim();
    return { commit, parent };
  } finally {
    rmSync(index, { force: true });
  }
}

/** Takes the next checkpoint of the task: `refs/oasis/task-<N>/run-<M>`, M one past the last. */
export async function recordCheckpoint(cwd: string, task: number, scope = ""): Promise<Checkpoint> {
  const have = await listCheckpoints(cwd, task, scope);
  const run = (have.at(-1)?.run ?? 0) + 1;
  const { commit, parent } = await snapshotTree(cwd, `Oasis checkpoint: task ${task}, run ${run}`);
  const ref = runRef(task, run, scope);
  await git(cwd, "update-ref", ref, commit);
  return { run, ref, commit, parent };
}

export interface RunDiff {
  task: number;
  run: number;
  ref: string;
  commit: string;
  /** What the run is compared with: the previous checkpoint, else the branch base. */
  from: string;
  files: FileChange[];
}

/** What one run changed: its checkpoint against the run before it (the first run: against `base`, the merge base). */
export async function runDiff(cwd: string, task: number, run: number, base: string, scope = ""): Promise<RunDiff> {
  const all = await listCheckpoints(cwd, task, scope);
  const i = all.findIndex((c) => c.run === run);
  if (i < 0) throw new Error(`task ${task} has no checkpoint for run ${run}`);
  const cp = all[i]!;
  const prev = all[i - 1];
  const baseRef = (await git(cwd, "rev-parse", "--verify", "--quiet", `origin/${base}`).catch(() => "")) ? `origin/${base}` : base;
  const from = prev?.commit ?? ((await git(cwd, "merge-base", baseRef, cp.commit).catch(() => "")) || cp.parent);
  const text = await gitEnv(cwd, {}, "diff", "--no-color", "--no-ext-diff", from, cp.commit);
  return { task, run, ref: cp.ref, commit: cp.commit, from, files: parseDiff(text) };
}

/** Deletes every ref under a prefix (`taskPrefix(...)/` for one task, `scopePrefix(scope)` for a workspace). Best effort. */
export async function pruneRefs(cwd: string, prefix: string): Promise<number> {
  const out = await git(cwd, "for-each-ref", "--format=%(refname)", prefix).catch(() => "");
  let n = 0;
  for (const ref of out.split("\n").map((l) => l.trim()).filter(Boolean)) {
    if (await git(cwd, "update-ref", "-d", ref).then(() => true, () => false)) n += 1;
  }
  return n;
}

/** Deletes a task's checkpoint and before-revert refs. */
export const pruneTask = (cwd: string, task: number, scope = ""): Promise<number> => pruneRefs(cwd, `${taskPrefix(task, scope)}/`);

/** Puts the tree in the state of a snapshot: branch to `parent`, the snapshot's changes as uncommitted changes. */
async function restoreState(cwd: string, parent: string, commit: string): Promise<void> {
  await git(cwd, "reset", "--hard", parent);
  await git(cwd, "clean", "-fd");
  await git(cwd, "read-tree", "-u", "-m", parent, commit);
  await git(cwd, "reset", "-q");
}

/**
 * Puts the worktree back to a checkpoint: the branch moves to the commit HEAD was on then, and the checkpoint's
 * uncommitted changes come back as uncommitted changes. Untracked files the checkpoint did not have are removed
 * (ignored files stay). The current state is saved first as `refs/oasis/<scope>/task-<N>/before-revert-<M>-<time>`
 * (the time keeps a second revert from overwriting the first), so a revert can be undone. When the checkout fails,
 * the saved state is put back and the error is thrown.
 */
export async function revertToCheckpoint(cwd: string, task: number, run: number, scope = ""): Promise<{ checkpoint: Checkpoint; saved: string }> {
  const cp = (await listCheckpoints(cwd, task, scope)).find((c) => c.run === run);
  if (!cp) throw new Error(`task ${task} has no checkpoint for run ${run}`);
  const now = await snapshotTree(cwd, `Oasis: state before reverting task ${task} to run ${run}`);
  let saved = `${taskPrefix(task, scope)}/before-revert-${run}-${Date.now()}`;
  while (await git(cwd, "rev-parse", "--verify", "--quiet", saved).then(() => true, () => false)) saved += "x";
  await git(cwd, "update-ref", saved, now.commit);
  try {
    await restoreState(cwd, cp.parent, cp.commit);
  } catch (e) {
    await restoreState(cwd, now.parent, now.commit).catch(() => undefined);
    throw e;
  }
  return { checkpoint: cp, saved };
}
