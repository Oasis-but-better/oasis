// The snapshot's `usage` card, computed from the lead's usage rows.

import type { UsageSummary } from "../contract/index.ts";
import type { Clock } from "../core/index.ts";
import type { UsageRecord } from "../agent/pricing.ts";
import type { Store } from "../store/index.ts";

const DAY_MS = 86_400_000;

export function usageSummary(store: Store, clock: Clock): UsageSummary {
  const now = clock.now();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
  const weekAgo = new Date(now.getTime() - 7 * DAY_MS).toISOString();
  let costToday = 0;
  let cost7 = 0;
  let tokens = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let hit = 0;
  let cacheWrite = 0;
  let context = 0;
  let billing: UsageSummary["billing"] = "api";
  for (const row of store.listUsage(weekAgo)) {
    const u = row.value as UsageRecord;
    cost7 += u.cost ?? 0;
    billing = u.billing ?? billing;
    if (row.ts < startOfToday) continue;
    costToday += u.cost ?? 0;
    tokens += (u.context_tokens ?? 0) + (u.output ?? 0);
    tokensIn += u.context_tokens ?? 0;
    tokensOut += u.output ?? 0;
    hit += u.cache_hit ?? 0;
    cacheWrite += u.cache_write ?? 0;
    context += u.context_tokens ?? 0;
  }
  const bal = store.get<{ amount: number; currency: string; read_at: string }>("settings", "balance:deepseek");
  return {
    billing,
    ...(bal ? { balance: { amount: bal.amount, currency: bal.currency, read_at: bal.read_at } } : {}),
    cost_today: costToday,
    cost_7d_avg: cost7 / 7,
    tokens_today: tokens,
    tokens_in_today: tokensIn,
    tokens_out_today: tokensOut,
    tokens_cache_read_today: hit,
    tokens_cache_write_today: cacheWrite,
    cache_hit_ratio: context > 0 ? hit / context : 0,
  };
}
