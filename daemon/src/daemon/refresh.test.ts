import { describe, expect, it, vi } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { parseCommandFrame } from "../contract/index.ts";
import { Refresher, createRefreshHandler, startEvery } from "./refresh.ts";

function readers() {
  const calls: string[] = [];
  const mk = (k: string) => async () => void calls.push(k);
  return { calls, r: { limits: mk("limits"), worker_clis: mk("worker_clis"), repos: mk("repos"), tools: mk("tools") } };
}

describe("Refresher", () => {
  it("runs every kind by default", async () => {
    const { calls, r } = readers();
    const out = await new Refresher(r, fixedClock()).run();
    expect(calls.sort()).toEqual(["limits", "repos", "tools", "worker_clis"]);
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
    const again = await f.run(["limits", "repos"]);
    expect(again).toEqual({ refreshed: ["repos"], skipped: ["limits"] });
    clock.advance(11_000);
    await f.run(["limits"]);
    expect(calls).toEqual(["limits", "repos", "limits"]);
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
    expect(p({ what: ["limits", "repos"] }).ok).toBe(true);
    expect(p({ what: ["nope"] }).ok).toBe(false);
  });

  it("answers ok with what ran", async () => {
    const { r } = readers();
    const h = createRefreshHandler(new Refresher(r, fixedClock())) as unknown as {
      prepare(a: unknown): Promise<unknown>; apply(tx: unknown, a: unknown, p: unknown): unknown;
    };
    const prepared = await h.prepare({ what: ["tools"] });
    expect(h.apply(undefined, {}, prepared)).toEqual({ ok: true, refreshed: ["tools"], skipped: [] });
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
