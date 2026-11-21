// Pricing and usage records (daemon/agent-loop.md, "Cost and balance").
// DeepSeek reports cache hit and miss tokens but no cost, and pi-ai's catalog holds the peak rates,
// so the daemon prices each request itself: peak rate, or half of it off-peak.

import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import type { Billing } from "../contract/index.ts";

/** Peak: 01:00-04:00 and 06:00-10:00 UTC, Monday to Friday (DeepSeek pricing page, 2026-11-21). */
export function isDeepseekPeak(at: Date): boolean {
  const day = at.getUTCDay();
  if (day === 0 || day === 6) return false;
  const h = at.getUTCHours();
  return (h >= 1 && h < 4) || (h >= 6 && h < 10);
}

export const OFF_PEAK_FACTOR = 0.5;

const round = (n: number): number => Math.round(n * 1e9) / 1e9;

/** Cost in USD for one request. `rates` are catalog (peak) prices per million tokens. */
export function priceDeepseek(
  usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">,
  rates: { input: number; output: number; cacheRead: number },
  at: Date,
): { cost: number; peak: boolean } {
  const peak = isDeepseekPeak(at);
  const miss = usage.input + usage.cacheWrite;
  const base = (miss * rates.input + usage.cacheRead * rates.cacheRead + usage.output * rates.output) / 1e6;
  return { cost: round(peak ? base : base * OFF_PEAK_FACTOR), peak };
}

/** One row in the store's `usage` table. */
export interface UsageRecord {
  kind: "request" | "compaction";
  provider: string;
  model: string;
  billing: Billing;
  /** Uncached input (cache miss) tokens. */
  input: number;
  cache_hit: number;
  cache_write: number;
  output: number;
  reasoning: number;
  /** Everything the request read: input + cache hit + cache write. */
  context_tokens: number;
  /** USD. Absent for subscription billing. */
  cost?: number;
  /** "provider": billed by the provider (pi-ai `totalFromProvider`); "estimated": from rates; "none": subscription. */
  cost_source: "provider" | "estimated" | "none";
  peak?: boolean;
}

export function usageRecord(
  kind: UsageRecord["kind"],
  model: Model<Api>,
  billing: Billing,
  usage: Usage,
  at: Date,
): UsageRecord {
  const rec: UsageRecord = {
    kind,
    provider: model.provider,
    model: model.id,
    billing,
    input: usage.input,
    cache_hit: usage.cacheRead,
    cache_write: usage.cacheWrite,
    output: usage.output,
    reasoning: usage.reasoning ?? 0,
    context_tokens: usage.input + usage.cacheRead + usage.cacheWrite,
    cost_source: "none",
  };
  if (billing === "subscription") return rec;
  if (model.provider === "deepseek") {
    const p = priceDeepseek(usage, model.cost, at);
    return { ...rec, cost: p.cost, cost_source: "estimated", peak: p.peak };
  }
  return { ...rec, cost: usage.cost.total, cost_source: usage.cost.totalFromProvider ? "provider" : "estimated" };
}
