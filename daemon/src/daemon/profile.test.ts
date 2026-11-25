import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { fixedClock } from "../core/clock.ts";
import { workspaceLayer } from "../agent/prompt.ts";
import { Store } from "../store/index.ts";
import { countSimulators, probeTools } from "./toolStatus.ts";
import { weekStats } from "./stats.ts";
import { usageSummary } from "./usage.ts";

let dir: string;
let store: Store;
const clock = fixedClock();
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "profile-"));
  store = new Store({ dataDir: dir, clock });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("probeTools", () => {
  const out = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
  const missing: RunResult = { code: 127, stdout: "", stderr: "", notFound: true };
  const runner = (table: Record<string, RunResult>): Runner => ({
    async run(cmd, args) { return table[[cmd, ...args].join(" ")] ?? table[cmd] ?? missing; },
  });

  it("reads versions and the simulator count, and marks a missing tool", async () => {
    const sims = JSON.stringify({ devices: { "iOS 26.0": [{ name: "a" }, { name: "b" }], "iOS 26.1": [{ name: "c" }] } });
    const r = runner({
      "git --version": out("git version 2.47.1\n"),
      "gh --version": out("gh version 2.63.0 (2025-01-01)\n"),
      "xcodebuild -version": out("Xcode 16.2\nBuild version 16C5032a\n"),
      "xcrun simctl list devices available -j": out(sims),
    });
    const tools = await probeTools(r, clock.now());
    expect(tools.map((t) => t.name)).toEqual(["git", "gh", "xcodebuild", "tailscale"]);
    expect(tools[0]).toMatchObject({ installed: true, version: "2.47.1" });
    expect(tools[1]).toMatchObject({ installed: true, version: "2.63.0" });
    expect(tools[2]).toMatchObject({ installed: true, version: "16.2", simulators: 3 });
    expect(tools[3]).toMatchObject({ installed: false });
    expect(tools[3]).not.toHaveProperty("version");
  });

  it("counts simulators from the JSON only", () => {
    expect(countSimulators("not json")).toBeUndefined();
    expect(countSimulators(JSON.stringify({ devices: {} }))).toBe(0);
  });
});

describe("weekStats", () => {
  it("counts the last 7 days from the log: merges, tasks, active worker time, first-try checks", () => {
    const at = (offsetMs: number) => new Date(clock.now().getTime() + offsetMs);
    const log = (session: string, body: Record<string, unknown>, when: Date) => {
      const c = fixedClock(when);
      const s = new Store({ dataDir: dir, clock: c });
      s.appendEvent(session as `worker:${number}`, body as never);
      s.close();
    };
    // Reopen on the same db with a moving clock: one store handle per write keeps the test simple.
    store.close();
    const day = 86_400_000;
    log("worker:1", { type: "phase", phase: "plan", summary: "Worker started" }, at(-2 * day));
    log("worker:1", { type: "message", role: "assistant", text: "a" }, at(-2 * day + 5 * 60_000)); // 5 min active
    log("worker:1", { type: "message", role: "assistant", text: "b" }, at(-2 * day + 60 * 60_000)); // 55 min idle: not counted
    log("worker:1", { type: "check", command: "npm test", ok: true, summary: "passed" }, at(-2 * day + 61 * 60_000)); // 1 min
    log("worker:2", { type: "check", command: "npm test", ok: false, summary: "failed" }, at(-1 * day));
    log("worker:2", { type: "check", command: "npm test", ok: true, summary: "passed" }, at(-1 * day + 60_000)); // retry: not first try
    log("worker:3", { type: "check", command: "npm test", ok: true, summary: "passed" }, at(-9 * day)); // before the window
    log("worker:3", { type: "message", role: "assistant", text: "old" }, at(-9 * day + 1000));
    log("agent:w", { type: "user_action", action: "merge_pr", pr: 1, source: "ios" }, at(-1 * day));
    log("agent:w", { type: "user_action", action: "merge_pr", pr: 2, source: "tui" }, at(-10 * day));
    log("agent:w", { type: "user_action", action: "close_pr", pr: 3, source: "ios" }, at(-1 * day));
    store = new Store({ dataDir: dir, clock });
    const s = weekStats(store, clock);
    expect(s).toMatchObject({ prs_merged: 1, tasks_run: 2, checks_total: 2, checks_first_try: 1 });
    expect(s.worker_seconds).toBe(6 * 60 + 60); // 5 min + 1 min, plus worker 2's 1 min gap
  });

  it("is all zeros on an empty log", () => {
    expect(weekStats(store, clock)).toMatchObject({ prs_merged: 0, tasks_run: 0, worker_seconds: 0, checks_total: 0, checks_first_try: 0 });
  });
});

describe("usage cache split", () => {
  it("sums cache reads and writes since local midnight", () => {
    const rec = (hit: number, write: number) => ({ kind: "request", provider: "p", model: "m", billing: "api", input: 10, cache_hit: hit, cache_write: write, output: 5, reasoning: 0, context_tokens: 10 + hit + write, cost: 0.01, cost_source: "estimated" });
    store.addUsage("agent:w", rec(100, 20));
    store.addUsage("agent:w", rec(50, 0));
    const u = usageSummary(store, clock);
    expect(u).toMatchObject({ tokens_cache_read_today: 150, tokens_cache_write_today: 20, tokens_in_today: 190 });
  });
});

describe("lead prompt", () => {
  it("names the user when a name is set", () => {
    expect(workspaceLayer({ name: "W" }, "w", "Ada")).toContain("The user's name: Ada.");
    expect(workspaceLayer({ name: "W" }, "w")).not.toContain("The user's name");
  });
});
