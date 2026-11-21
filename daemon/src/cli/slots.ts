// Two-slot layout under `<root>/app`: slots/a, slots/b (git worktrees of the source clone),
// `current` (a symlink to the live slot) and state.json. The shape follows the old fork's app-channel.

import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CliContext } from "./context.ts";
import type { Paths } from "./paths.ts";

export type Slot = "a" | "b";

export interface AppState {
  /** The git clone that updates come from. */
  source?: string;
  live?: Slot | null;
  commit?: string;
  /** The slot that was live before the last swap. */
  previous?: Slot | null;
  updatedAt?: string;
}

export const idleSlot = (live: Slot | null | undefined): Slot => (live === "a" ? "b" : "a");

export function readState(paths: Paths): AppState {
  try {
    return JSON.parse(readFileSync(paths.app.state, "utf8")) as AppState;
  } catch {
    return {};
  }
}

export function writeState(paths: Paths, state: AppState): void {
  mkdirSync(dirname(paths.app.state), { recursive: true });
  writeFileSync(paths.app.state, JSON.stringify(state, null, 2) + "\n");
}

/** The slot the `current` symlink points at, or null. */
export function liveSlot(paths: Paths): Slot | null {
  try {
    const name = basename(readlinkSync(paths.app.current));
    return name === "a" || name === "b" ? name : null;
  } catch {
    return null;
  }
}

/** Point `current` at a slot, atomically (new symlink, then rename over the old one). */
export function pointCurrent(paths: Paths, slot: Slot | null): void {
  mkdirSync(paths.app.dir, { recursive: true });
  if (slot === null) {
    rmSync(paths.app.current, { force: true });
    return;
  }
  const tmp = `${paths.app.current}.tmp`;
  rmSync(tmp, { force: true });
  symlinkSync(join(paths.app.slots, slot), tmp);
  renameSync(tmp, paths.app.current);
}

/** The `main.js` the daemon runs from: the live slot when there is one, else this install's own. */
export function daemonEntry(ctx: CliContext): string {
  const live = join(ctx.paths.app.current, "daemon", "dist", "cli", "main.js");
  try {
    lstatSync(ctx.paths.app.current);
    if (existsSync(live)) return live;
  } catch {
    // no current symlink
  }
  return ctx.entry;
}
