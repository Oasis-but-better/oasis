import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PullRequest, Task } from "../contract/index.ts";
import { GitHub, rollupChecks } from "./gh.ts";
import { syncPrs } from "./sync.ts";
import { harness, type Harness } from "./testkit.ts";

let h: Harness;
let view: Record<string, unknown>;
const calls: string[][] = [];
const gh = new GitHub(async (args) => {
  calls.push(args);
  return { stdout: JSON.stringify(view), stderr: "", code: 0 };
});

function seed(state: PullRequest["state"] = "open", number: number | null = 8): void {
  const pr: PullRequest = {
    id: 1, workspace: "pebble", task: 1, repo: "you/pebble-swift", ...(number !== null ? { number } : {}), title: "T", branch: "b",
    summary: "", oasis_check: "", files: [], state, touches_ui: false,
  };
  h.store.upsert("prs", "1", pr, "pebble");
  h.store.upsert("tasks", "1", { id: 1, workspace: "pebble", title: "T", status: { kind: "prReady", pr: 1 } } as unknown as Task, "pebble");
}

beforeEach(() => {
  h = harness();
  calls.length = 0;
  view = { state: "OPEN", url: "https://github.com/you/pebble-swift/pull/8", statusCheckRollup: [], reviewDecision: "" };
});
afterEach(() => h.close());

describe("rollupChecks", () => {
  it("fails on any failure, waits on anything unfinished, else passes", () => {
    expect(rollupChecks([])).toBeUndefined();
    expect(rollupChecks([{ status: "COMPLETED", conclusion: "SUCCESS" }, { status: "COMPLETED", conclusion: "SKIPPED" }])).toBe("passing");
    expect(rollupChecks([{ status: "IN_PROGRESS", conclusion: "" }, { status: "COMPLETED", conclusion: "SUCCESS" }])).toBe("pending");
    expect(rollupChecks([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "FAILURE" }])).toBe("failing");
    expect(rollupChecks([{ state: "SUCCESS" }])).toBe("passing"); // a commit status, not a check run
  });
});

describe("syncPrs", () => {
  it("records checks, review and the url of an open PR", async () => {
    seed();
    view = { ...view, statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }], reviewDecision: "APPROVED" };
    expect(await syncPrs({ store: h.store, bus: h.bus, gh })).toBe(1);
    const pr = h.store.get<PullRequest>("prs", "1");
    expect(pr).toMatchObject({ state: "open", checks: "passing", review: "approved", url: "https://github.com/you/pebble-swift/pull/8" });
    expect(h.states.some((s) => s.entity === "pr")).toBe(true);
    expect(await syncPrs({ store: h.store, bus: h.bus, gh })).toBe(0); // nothing new
  });

  it("ends the task and tells the lead when the PR was merged on GitHub", async () => {
    seed();
    view = { ...view, state: "MERGED" };
    await syncPrs({ store: h.store, bus: h.bus, gh });
    expect(h.store.get<PullRequest>("prs", "1")?.state).toBe("merged");
    expect(h.store.get<Task>("tasks", "1")?.status).toEqual({ kind: "merged", pr: 1 });
    expect(h.store.readEvents("agent:pebble").at(-1)).toMatchObject({ type: "user_action", action: "merge_pr", pr: 1, source: "github" });
  });

  it("stops the task when the PR was closed on GitHub", async () => {
    seed();
    view = { ...view, state: "CLOSED" };
    await syncPrs({ store: h.store, bus: h.bus, gh });
    expect(h.store.get<Task>("tasks", "1")?.status).toEqual({ kind: "stopped" });
    expect(h.store.readEvents("agent:pebble").at(-1)).toMatchObject({ action: "close_pr", source: "github" });
  });

  it("skips local PRs and PRs that are not open", async () => {
    seed("open", null);
    await syncPrs({ store: h.store, bus: h.bus, gh });
    seed("merged");
    await syncPrs({ store: h.store, bus: h.bus, gh });
    expect(calls).toEqual([]);
  });
});
