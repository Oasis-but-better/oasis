// The `refresh` command and the limits timer. A client asks for fresh reads of data that must stay current
// (plan limits, worker CLI status, PR checks, balance); the results go out as normal `state` frames.
// A repeat of the same kind within DEBOUNCE_MS is skipped (the command still acks ok).

import type { CommandArgs, CommandName } from "../contract/index.ts";
import { REFRESH_KINDS, type RefreshKind } from "../contract/index.ts";
import type { Clock, CommandHandler } from "../core/index.ts";

export const DEBOUNCE_MS = 20_000;
export const LIMITS_EVERY_MS = 10 * 60_000;

export type RefreshReaders = Partial<Record<RefreshKind, () => Promise<unknown>>>;

export interface RefreshResult {
  refreshed: RefreshKind[];
  skipped: RefreshKind[];
}

export class Refresher {
  private last = new Map<RefreshKind, number>();
  private busy = new Map<RefreshKind, Promise<void>>();

  constructor(
    private readonly readers: RefreshReaders,
    private readonly clock: Clock,
    private readonly debounceMs = DEBOUNCE_MS,
  ) {}

  /** Re-reads each kind now (default all). A failed read is swallowed: the last stored value stays. */
  async run(what: readonly RefreshKind[] = REFRESH_KINDS): Promise<RefreshResult> {
    const out: RefreshResult = { refreshed: [], skipped: [] };
    const jobs: Promise<void>[] = [];
    for (const kind of new Set(what)) {
      const read = this.readers[kind];
      if (!read) continue;
      const running = this.busy.get(kind);
      const now = this.clock.now().getTime();
      const at = this.last.get(kind);
      if (running) {
        out.skipped.push(kind);
        jobs.push(running);
        continue;
      }
      if (at !== undefined && now - at < this.debounceMs) {
        out.skipped.push(kind);
        continue;
      }
      this.last.set(kind, now);
      out.refreshed.push(kind);
      const job = read().then(() => undefined, () => undefined).finally(() => this.busy.delete(kind));
      this.busy.set(kind, job);
      jobs.push(job);
    }
    await Promise.all(jobs);
    return out;
  }
}

/** Runs `fn` every `everyMs` until stopped. The timer never holds the process open. Timers are injectable for tests. */
export function startEvery(
  fn: () => void,
  everyMs: number,
  timers: { set?: (f: () => void, ms: number) => { unref?: () => void }; clear?: (h: never) => void } = {},
): () => void {
  const h = (timers.set ?? ((f, ms) => setInterval(f, ms)))(fn, everyMs);
  h.unref?.();
  return () => (timers.clear ?? ((x: never) => clearInterval(x as ReturnType<typeof setInterval>)))(h as never);
}

export function createRefreshHandler(refresher: Refresher): CommandHandler<CommandName, never> {
  const h: CommandHandler<"refresh", RefreshResult> = {
    cmd: "refresh",
    prepare: (args: CommandArgs<"refresh">) => refresher.run(args.what),
    apply: (_tx, _args, result) => ({ ok: true, ...result }),
  };
  return h as unknown as CommandHandler<CommandName, never>;
}
