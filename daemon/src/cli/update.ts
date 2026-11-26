// `oasis update`: build the new commit into the idle slot, verify it, swap the symlink, restart.
// A failed build or verify leaves the running daemon alone. A failed restart rolls the symlink back.
// Design follows the old fork's scripts/app-channel.mjs (two slots, staged build, swap); the code is new.

import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliContext } from "./context.ts";
import type { RunResult } from "./runner.ts";
import { installVault } from "./vaultSetup.ts";
import { ensureSkillsLink } from "../skills/skills.ts";
import { idleSlot, liveSlot, pointCurrent, readState, writeState } from "./slots.ts";
import type { Slot } from "./slots.ts";

export interface UpdateOptions {
  /** Git ref to build. Default `origin/main`. */
  ref?: string;
  /** Skip `git fetch` (for a local ref). */
  noFetch?: boolean;
  /** The clone to update from. Default: the one recorded in state.json, else derived from this install. */
  source?: string;
  /** Restart the daemon. Called only when it was running before the update. */
  restart: () => Promise<{ ok: boolean; message: string }>;
  /** Whether the daemon runs now. */
  isRunning: () => boolean;
}

export interface UpdateResult {
  ok: boolean;
  /** `updated`, `current` (nothing newer) or `failed`. */
  outcome: "updated" | "current" | "failed";
  message: string;
  slot?: Slot;
  commit?: string;
  rolledBack?: boolean;
}

/** `<repo>/daemon/dist/cli/main.js` to `<repo>`. */
export function sourceFromEntry(entry: string): string {
  return dirname(dirname(dirname(dirname(dirname(entry)))));
}

const fail = (message: string, extra: Partial<UpdateResult> = {}): UpdateResult => ({ ok: false, outcome: "failed", message, ...extra });
const tail = (r: RunResult) => (r.stderr.trim() || r.stdout.trim()).split("\n").slice(-3).join(" | ");

export const LOCK_STALE_MS = 10 * 60_000;

/** O_EXCL lock so two updates cannot run at once. A lock older than LOCK_STALE_MS is taken over. */
function acquireLock(ctx: CliContext): boolean {
  const file = ctx.paths.app.lock;
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, at: ctx.clock.now().toISOString() }));
      closeSync(fd);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let at = 0;
      try {
        at = Date.parse((JSON.parse(readFileSync(file, "utf8")) as { at: string }).at);
      } catch {
        // unreadable lock counts as stale
      }
      if (ctx.clock.now().getTime() - at < LOCK_STALE_MS) return false;
      rmSync(file, { force: true });
    }
  }
  return false;
}

export async function updateDaemon(ctx: CliContext, opts: UpdateOptions): Promise<UpdateResult> {
  if (!acquireLock(ctx)) return fail(`another update is running (lock ${ctx.paths.app.lock})`);
  try {
    return await updateLocked(ctx, opts);
  } finally {
    rmSync(ctx.paths.app.lock, { force: true });
  }
}

async function updateLocked(ctx: CliContext, opts: UpdateOptions): Promise<UpdateResult> {
  const { paths, runner } = ctx;
  const state = readState(paths);
  // install.sh's shim exports OASIS_SOURCE (the clone), because a slot's own path is not the clone.
  const source = opts.source ?? state.source ?? ctx.env.OASIS_SOURCE ?? sourceFromEntry(ctx.entry);
  const ref = opts.ref ?? "origin/main";
  const git = (args: string[], cwd = source) => runner.run("git", ["-C", cwd, ...args]);

  if (!existsSync(source)) return fail(`source clone not found: ${source}`);

  if (!opts.noFetch) {
    const f = await git(["fetch", "origin"]);
    if (f.code !== 0) return fail(`git fetch failed: ${tail(f)}`);
  }
  const rev = await git(["rev-parse", "--verify", `${ref}^{commit}`]);
  if (rev.code !== 0) return fail(`cannot resolve ${ref}: ${tail(rev)}`);
  const commit = rev.stdout.trim();

  const live = liveSlot(paths);
  if (live !== null && state.commit === commit) {
    return { ok: true, outcome: "current", message: `already at ${commit.slice(0, 7)}`, slot: live, commit };
  }

  // ---- stage into the idle slot ----
  const slot = idleSlot(live);
  const slotDir = join(paths.app.slots, slot);
  mkdirSync(paths.app.slots, { recursive: true });
  mkdirSync(paths.app.logs, { recursive: true });
  const log = join(paths.app.logs, `${commit.slice(0, 12)}.log`);
  const step = async (label: string, r: RunResult) => {
    appendFileSync(log, `\n$ ${label}\n${r.stdout}${r.stderr}\n[exit ${r.code}]\n`);
    return r;
  };

  if (existsSync(slotDir)) {
    await step("git worktree remove", await git(["worktree", "remove", "--force", slotDir]));
    rmSync(slotDir, { recursive: true, force: true });
    await git(["worktree", "prune"]);
  }
  const add = await step("git worktree add", await git(["worktree", "add", "--detach", slotDir, commit]));
  if (add.code !== 0) return fail(`stage failed: ${tail(add)} (log ${log})`);

  const daemonDir = join(slotDir, "daemon");
  const ci = await step("npm ci", await runner.run("npm", ["ci"], { cwd: daemonDir }));
  if (ci.code !== 0) return fail(`npm ci failed: ${tail(ci)} (log ${log})`);
  const build = await step("npm run build", await runner.run("npm", ["run", "build"], { cwd: daemonDir }));
  if (build.code !== 0) return fail(`build failed: ${tail(build)} (log ${log})`);

  // ---- verify: the built CLI starts ----
  const main = join(daemonDir, "dist", "cli", "main.js");
  if (!existsSync(main)) return fail(`build left no ${main}`);
  const ver = await step("main.js --version", await runner.run(ctx.nodePath, [main, "--version"], { cwd: daemonDir }));
  if (ver.code !== 0) return fail(`new build does not start: ${tail(ver)} (log ${log})`);

  // ---- vault helper: rebuilt and signed from the new commit; a failure keeps the old helper and never blocks the update ----
  const vault = await installVault(ctx, join(daemonDir, "vault"));
  appendFileSync(log, `\n[vault] ${vault.message}\n`);

  // ---- swap ----
  const wasRunning = opts.isRunning();
  const before = readState(paths);
  pointCurrent(paths, slot);
  // ~/.oasis/skills follows the new build even when no daemon restarts (the daemon also links it at start).
  appendFileSync(log, `\n[skills] ${ensureSkillsLink(paths.userHome, join(daemonDir, "oasis-skills")).message}\n`);
  writeState(paths, { ...before, source, live: slot, commit, previous: live, updatedAt: ctx.clock.now().toISOString() });

  if (!wasRunning) return { ok: true, outcome: "updated", message: `updated to ${commit.slice(0, 7)} (daemon was not running)`, slot, commit };

  const r = await opts.restart();
  if (r.ok) return { ok: true, outcome: "updated", message: `updated to ${commit.slice(0, 7)} and restarted`, slot, commit };

  // ---- roll back ----
  pointCurrent(paths, live);
  writeState(paths, { ...before, source, live, updatedAt: ctx.clock.now().toISOString() });
  const again = await opts.restart();
  return fail(
    `restart failed on ${commit.slice(0, 7)}: ${r.message}. Rolled back${live ? ` to slot ${live}` : ""}${again.ok ? "" : `; the old version also failed to restart: ${again.message}`}`,
    { rolledBack: true, slot: live ?? undefined, commit },
  );
}
