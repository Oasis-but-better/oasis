// The Profile page's "This week": counted from the session log, over the last 7 days. Nothing is stored.

import type { WeekStats } from "../contract/index.ts";
import type { Clock } from "../core/index.ts";
import type { Store } from "../store/index.ts";

const DAY_MS = 86_400_000;
/** A pause between two worker lines longer than this is idle time (waiting on the user), not worker time. */
const IDLE_GAP_MS = 10 * 60_000;

export function weekStats(store: Store, clock: Clock): WeekStats {
  const now = clock.now();
  const since = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  const prsMerged = store.eventsOfType("user_action", "agent:", since, "merge_pr").length;

  // Worker lines per task: active time is the sum of gaps up to IDLE_GAP_MS; a task ran when it has a line in the window.
  const tasks = new Set<string>();
  let activeMs = 0;
  let last: { session: string; at: number } | undefined;
  for (const r of store.eventTimes("worker:", since)) {
    const at = Date.parse(r.ts);
    tasks.add(r.session);
    if (last && last.session === r.session && at - last.at <= IDLE_GAP_MS) activeMs += at - last.at;
    last = { session: r.session, at };
  }

  // A task's first check decides "first try"; it counts in the week its first check ran.
  let checks = 0;
  let firstTry = 0;
  const seen = new Set<string>();
  for (const c of store.eventsOfType("check", "worker:", "")) {
    if (seen.has(c.session)) continue;
    seen.add(c.session);
    if (c.ts < since) continue;
    checks++;
    if (c.ok) firstTry++;
  }
  return { since, prs_merged: prsMerged, tasks_run: tasks.size, worker_seconds: Math.round(activeMs / 1000), checks_total: checks, checks_first_try: firstTry };
}
