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

/** False when any window of the provider is at 95% or more and has not reset yet. */
export function hasHeadroom(limits: readonly PlanLimit[], provider: WorkerProvider, now: Date): boolean {
  for (const l of limits) {
    if (l.provider !== provider) continue;
    for (const w of l.windows) if (w.used >= NEAR_LIMIT && new Date(w.resets_at).getTime() > now.getTime()) return false;
  }
  return true;
}

/** Earliest reset among the provider's full windows of the worker CLI's rows (to wake the queue), or null. */
export function nextReset(limits: readonly PlanLimit[], provider: WorkerProvider, now: Date): Date | null {
  let best: Date | null = null;
  for (const l of limits) {
    if (l.provider !== provider) continue;
    for (const w of l.windows) {
      const at = new Date(w.resets_at);
      if (w.used >= NEAR_LIMIT && at.getTime() > now.getTime() && (!best || at < best)) best = at;
    }
  }
  return best;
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

/** The state id of a limit row: `<provider>`, or `<provider>:<group>` for a group. */
export const limitId = (l: PlanLimit): string => (l.group ? `${l.provider}:${l.group}` : l.provider);

/** Reads each provider account's windows, keeps them in the `limits` table and announces them. */
export class LimitBook {
  constructor(
    private readonly store: Store,
    private readonly readers: readonly LimitReader[],
    private readonly announce: (l: PlanLimit) => void,
    private readonly account: {
      /** The account each provider's CLI is signed in to now. A row read without one is stamped with it. */
      of?: (provider: WorkerProvider) => string | undefined;
      /** A row left the table. */
      forget?: (id: string) => void;
    } = {},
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

  /** Store limits and announce them. */
  put(readings: readonly PlanLimit[]): void {
    if (readings.length === 0) return;
    const fresh = readings.map((l) => {
      const account = l.account ?? this.account.of?.(l.provider);
      return account ? { ...l, account } : l;
    });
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

  /**
   * Drop a provider's rows read on another account, or on no known account: after a sign-in switch they describe a plan this
   * Mac no longer uses. The next run on the current account writes fresh windows.
   */
  forgetOtherAccounts(provider: WorkerProvider, account: string): void {
    const stale = this.all().filter((l) => l.provider === provider && l.account !== account);
    if (stale.length === 0) return;
    this.store.transaction((tx) => {
      for (const l of stale) {
        tx.remove("limits", limitId(l));
        tx.afterCommit(() => this.account.forget?.(limitId(l)));
      }
    });
  }
}
