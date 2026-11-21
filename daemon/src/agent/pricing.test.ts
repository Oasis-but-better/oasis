import { describe, expect, it } from "vitest";
import { isDeepseekPeak, OFF_PEAK_FACTOR, priceDeepseek, usageRecord } from "./pricing.ts";

const rates = { input: 0.3, output: 1.2, cacheRead: 0.006 };
const usage = { input: 1_000_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 0 };

describe("deepseek peak hours", () => {
  it("peak is 01-04 and 06-10 UTC, Monday to Friday", () => {
    expect(isDeepseekPeak(new Date("2026-11-23T02:00:00Z"))).toBe(true); // Mon
    expect(isDeepseekPeak(new Date("2026-11-23T01:00:00Z"))).toBe(true);
    expect(isDeepseekPeak(new Date("2026-11-23T03:59:59Z"))).toBe(true);
    expect(isDeepseekPeak(new Date("2026-11-23T04:00:00Z"))).toBe(false);
    expect(isDeepseekPeak(new Date("2026-11-23T05:00:00Z"))).toBe(false);
    expect(isDeepseekPeak(new Date("2026-11-23T06:00:00Z"))).toBe(true);
    expect(isDeepseekPeak(new Date("2026-11-23T10:00:00Z"))).toBe(false);
    expect(isDeepseekPeak(new Date("2026-11-23T00:59:00Z"))).toBe(false);
  });

  it("weekends are off-peak all day", () => {
    expect(isDeepseekPeak(new Date("2026-11-21T02:00:00Z"))).toBe(false); // Sat
    expect(isDeepseekPeak(new Date("2026-11-22T07:00:00Z"))).toBe(false); // Sun
  });
});

describe("pricing", () => {
  it("peak charges the catalog rates", () => {
    const p = priceDeepseek(usage, rates, new Date("2026-11-23T02:00:00Z"));
    expect(p.peak).toBe(true);
    expect(p.cost).toBeCloseTo(0.3 + 0.12 + 0.012, 9);
  });

  it("off-peak is half price", () => {
    const peak = priceDeepseek(usage, rates, new Date("2026-11-23T02:00:00Z"));
    const off = priceDeepseek(usage, rates, new Date("2026-11-23T12:00:00Z"));
    expect(off.peak).toBe(false);
    expect(off.cost).toBeCloseTo(peak.cost * OFF_PEAK_FACTOR, 9);
  });

  it("usage record carries cache hit and miss and the cost source", () => {
    const model = { provider: "deepseek", id: "deepseek-flash", cost: { ...rates, cacheWrite: 0 } } as never;
    const u = { ...usage, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const rec = usageRecord("request", model, "api", u, new Date("2026-11-23T02:00:00Z"));
    expect(rec).toMatchObject({ provider: "deepseek", input: 1_000_000, cache_hit: 2_000_000, context_tokens: 3_000_000, cost_source: "estimated", peak: true });
    const sub = usageRecord("request", model, "subscription", u, new Date("2026-11-23T02:00:00Z"));
    expect(sub.cost).toBeUndefined();
    expect(sub.cost_source).toBe("none");
  });
});
