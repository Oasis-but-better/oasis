// Worker slots and plan-limit headroom. Pure: the manager supplies the numbers.

import type { PlanLimit, WorkerProvider } from "../contract/index.ts";
import type { LimitReader } from "../core/index.ts";
import type { Store } from "../store/index.ts";

export const DEFAULT_MAX_WORKERS = 3;
/** A task queues when a window of its provider is at this share or more. */
export const NEAR_LIMIT = 0.95;

export interface Queued {
  task: number;
  provider: WorkerProvider;
}

/** False when any window of the provider is at 95% or more and has not reset yet. Rows from the lead's own replies are another account: not counted. */
export function hasHeadroom(limits: readonly PlanLimit[], provider: WorkerProvider, now: Date): boolean {
  for (const l of limits) {
    if (l.provider !== provider || l.source === "lead") continue;
    for (const w of l.windows) if (w.used >= NEAR_LIMIT && new Date(w.resets_at).getTime() > now.getTime()) return false;
  }
  return true;
}

/** Earliest reset among the provider's full windows of the worker CLI's rows (to wake the queue), or null. */
export function nextReset(limits: readonly PlanLimit[], provider: WorkerProvider, now: Date): Date | null {
  let best: Date | null = null;
  for (const l of limits) {
    if (l.provider !== provider || l.source === "lead") continue;
    for (const w of l.windows) {
      const at = new Date(w.resets_at);
      if (w.used >= NEAR_LIMIT && at.getTime() > now.getTime() && (!best || at < best)) best = at;
    }
  }
  return best;
}

/** When the lead's own Claude plan frees up: the earliest future reset of a full window (95% or more) of the lead's own row (`source: "lead"`). */
export function leadLimitReset(limits: readonly PlanLimit[], now: Date): string | undefined {
  let best: Date | null = null;
  for (const l of limits) {
    if (l.provider !== "claude-code" || l.source !== "lead" || l.group) continue;
    for (const w of l.windows) {
      const at = new Date(w.resets_at);
      if (w.used >= NEAR_LIMIT && at.getTime() > now.getTime() && (!best || at < best)) best = at;
    }
  }
  return best?.toISOString();
}

/** First-in first-out, as many as free slots allow, skipping providers with no headroom. */
export function pickNext(queued: readonly Queued[], running: number, max: number, limits: readonly PlanLimit[], now: Date): Queued[] {
  const free = Math.max(0, max - running);
  const out: Queued[] = [];
  for (const q of queued) {
    if (out.length >= free) break;
    if (hasHeadroom(limits, q.provider, now)) out.push(q);
  }
  return out;
}

/** The lead's row has its own key: the worker CLI may be signed in to another account and keeps the plain `claude-code` row. */
export const limitId = (l: PlanLimit): string => (l.source === "lead" ? `lead:${l.provider}` : l.group ? `${l.provider}:${l.group}` : l.provider);

/** Reads each provider account's windows, keeps them in the `limits` table and announces them. */
export class LimitBook {
  constructor(
    private readonly store: Store,
    private readonly readers: readonly LimitReader[],
    private readonly announce: (l: PlanLimit) => void,
  ) {}

  all(): PlanLimit[] {
    return this.store.list<PlanLimit>("limits");
  }

  async refresh(provider?: WorkerProvider): Promise<PlanLimit[]> {
    const fresh: PlanLimit[] = [];
    for (const r of this.readers) {
      if (provider && r.provider !== provider) continue;
      try {
        fresh.push(...(await r.read()));
      } catch {
        /* a failed read keeps the last stored value */
      }
    }
    this.put(fresh);
    return this.all();
  }

  /** Store limits read from the lead's own provider responses. They are tagged `source: "lead"` and kept in their own row: worker headroom and resume times never use it. */
  putLead(fresh: readonly PlanLimit[]): void {
    this.put(fresh.map((l) => ({ ...l, source: "lead" as const })));
  }

  /** Store limits and announce them. */
  put(fresh: readonly PlanLimit[]): void {
    if (fresh.length === 0) return;
    const keep = new Set(fresh.map(limitId));
    this.store.transaction((tx) => {
      // A group the reader no longer reports (e.g. Antigravity's third-party models) leaves the table.
      if (fresh.some((l) => l.provider === "antigravity")) {
        for (const old of this.all()) if (old.provider === "antigravity" && !keep.has(limitId(old))) tx.remove("limits", limitId(old));
      }
      for (const l of fresh) {
        tx.upsert("limits", limitId(l), l);
        tx.afterCommit(() => this.announce(l));
      }
    });
  }
}
