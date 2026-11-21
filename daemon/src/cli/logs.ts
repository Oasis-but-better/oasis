// `oasis logs`: the session log as JSONL, straight from the events table (one stored line per event).

import type { LogEvent } from "../contract/index.ts";
import { Store } from "../store/index.ts";
import type { CliContext } from "./context.ts";

export interface LogsOptions {
  session?: string;
  follow?: boolean;
  /** Last N lines of history. Default: all. */
  tail?: number;
  /** Poll interval for --follow. Default 500 ms. */
  pollMs?: number;
  /** Ends a --follow loop. Tests use it; the real CLI stops on Ctrl-C. */
  shouldStop?: () => boolean;
}

const byTime = (a: LogEvent, b: LogEvent) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.session < b.session ? -1 : a.session > b.session ? 1 : a.seq - b.seq);

export async function runLogs(ctx: CliContext, opts: LogsOptions, write: (line: string) => void = (l) => ctx.io.say(l)): Promise<void> {
  const store = new Store({ dataDir: ctx.paths.data });
  try {
    const sessions = () => (opts.session ? [opts.session] : store.listSessions());
    const cursor = new Map<string, number>();
    const fresh = (): LogEvent[] => {
      const out: LogEvent[] = [];
      for (const s of sessions()) {
        const events = store.readEvents(s as never, cursor.get(s) ?? 0);
        if (events.length > 0) cursor.set(s, events[events.length - 1]!.seq);
        out.push(...events);
      }
      return out.sort(byTime);
    };
    let history = fresh();
    if (opts.tail !== undefined) history = history.slice(Math.max(0, history.length - opts.tail));
    for (const e of history) write(JSON.stringify(e));
    if (!opts.follow) return;
    while (!opts.shouldStop?.()) {
      await ctx.sleep(opts.pollMs ?? 500);
      for (const e of fresh()) write(JSON.stringify(e));
    }
  } finally {
    store.close();
  }
}
