import { describe, expect, it, vi } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { parseCommandFrame } from "../contract/index.ts";
import { Refresher, createRefreshHandler, startEvery } from "./refresh.ts";

function readers() {
  const calls: string[] = [];
  const mk = (k: string) => async () => void calls.push(k);
  return { calls, r: { limits: mk("limits"), worker_clis: mk("worker_clis"), prs: mk("prs"), balance: mk("balance") } };
}

describe("Refresher", () => {
  it("runs every kind by default", async () => {
    const { calls, r } = readers();
    const out = await new Refresher(r, fixedClock()).run();
    expect(calls.sort()).toEqual(["balance", "limits", "prs", "worker_clis"]);
    expect(out.skipped).toEqual([]);
  });

  it("runs only the kinds asked for", async () => {
    const { calls, r } = readers();
    await new Refresher(r, fixedClock()).run(["limits"]);
    expect(calls).toEqual(["limits"]);
  });

  it("skips a repeat within 20 s per kind, then runs again", async () => {
    const { calls, r } = readers();
    const clock = fixedClock();
    const f = new Refresher(r, clock);
    await f.run(["limits"]);
    clock.advance(10_000);
    const again = await f.run(["limits", "prs"]);
    expect(again).toEqual({ refreshed: ["prs"], skipped: ["limits"] });
    clock.advance(11_000);
    await f.run(["limits"]);
    expect(calls).toEqual(["limits", "prs", "limits"]);
  });

  it("a failing read does not throw", async () => {
    const f = new Refresher({ limits: async () => { throw new Error("boom"); } }, fixedClock());
    await expect(f.run(["limits"])).resolves.toEqual({ refreshed: ["limits"], skipped: [] });
  });

  it("a kind with no reader is left out", async () => {
    const out = await new Refresher({}, fixedClock()).run();
    expect(out).toEqual({ refreshed: [], skipped: [] });
  });
});

describe("refresh command", () => {
  it("parses with and without args and rejects an unknown kind", () => {
    const p = (args: unknown) => parseCommandFrame({ type: "command", id: "1", cmd: "refresh", args });
    expect(p({}).ok).toBe(true);
    expect(p({ what: ["limits", "prs"] }).ok).toBe(true);
    expect(p({ what: ["nope"] }).ok).toBe(false);
  });

  it("answers ok with what ran", async () => {
    const { r } = readers();
    const h = createRefreshHandler(new Refresher(r, fixedClock())) as unknown as {
      prepare(a: unknown): Promise<unknown>; apply(tx: unknown, a: unknown, p: unknown): unknown;
    };
    const prepared = await h.prepare({ what: ["balance"] });
    expect(h.apply(undefined, {}, prepared)).toEqual({ ok: true, refreshed: ["balance"], skipped: [] });
  });
});

describe("startEvery", () => {
  it("ticks on the interval and stops", () => {
    vi.useFakeTimers();
    try {
      const fn = vi.fn();
      const stop = startEvery(fn, 600_000);
      vi.advanceTimersByTime(1_200_000);
      expect(fn).toHaveBeenCalledTimes(2);
      stop();
      vi.advanceTimersByTime(1_200_000);
      expect(fn).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
