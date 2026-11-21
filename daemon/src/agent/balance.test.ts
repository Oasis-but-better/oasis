import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { Store } from "../store/index.ts";
import { BalancePoller, parseDeepseekBalance, readDeepseekBalance } from "./balance.ts";

// Fixture shaped like DeepSeek's documented GET /user/balance reply. Live check happens later with the user's key.
const FIXTURE = {
  is_available: true,
  balance_infos: [{ currency: "USD", total_balance: "12.50", granted_balance: "2.50", topped_up_balance: "10.00" }],
};

let dir: string;
let store: Store;
const clock = fixedClock();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-bal-"));
  store = new Store({ dataDir: dir, clock });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const okFetch = (calls: { url: string; auth: string }[]): typeof fetch =>
  (async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string>).Authorization! });
    return new Response(JSON.stringify(FIXTURE), { status: 200 });
  }) as never;

describe("deepseek balance", () => {
  it("parses the fixture", () => {
    const r = parseDeepseekBalance(FIXTURE, "t");
    expect(r).toMatchObject({ available: true, amount: 12.5, currency: "USD", read_at: "t" });
    expect(() => parseDeepseekBalance({}, "t")).toThrow();
  });

  it("calls the balance endpoint with the injected key", async () => {
    const calls: { url: string; auth: string }[] = [];
    const r = await readDeepseekBalance({ fetch: okFetch(calls), getKey: () => "test-key", store, clock });
    expect(calls).toEqual([{ url: "https://api.deepseek.com/user/balance", auth: "Bearer test-key" }]);
    expect(r?.amount).toBe(12.5);
  });

  it("without a key it makes no request", async () => {
    const calls: { url: string; auth: string }[] = [];
    expect(await readDeepseekBalance({ fetch: okFetch(calls), getKey: () => undefined, store, clock })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("poller stores the reading and never throws", async () => {
    const calls: { url: string; auth: string }[] = [];
    const p = new BalancePoller({ fetch: okFetch(calls), getKey: () => "k", store, clock });
    await p.poll();
    expect(store.get("settings", "balance:deepseek")).toMatchObject({ amount: 12.5 });
    const bad = new BalancePoller({ fetch: (async () => new Response("no", { status: 500 })) as never, getKey: () => "k", store, clock });
    expect(await bad.poll()).toBeUndefined();
    expect(store.get("settings", "balance:deepseek")).toMatchObject({ amount: 12.5 });
  });
});
