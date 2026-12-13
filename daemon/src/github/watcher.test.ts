import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PrReviewSignal, Repo, Workspace } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import { CommandError, type Runner } from "./exec.ts";
import { GitHub } from "./gh.ts";
import { createRepoAndPrHandlers } from "./handlers.ts";
import { commitFile, exec, harness, makeRemote, sh, tmp, type Harness } from "./testkit.ts";
import { AGENT_MARKER, GithubWatcher, type HookRunner } from "./watcher.ts";

let base: string;
let barePath: string;
let repoPath: string;
let repo: Repo;
let h: Harness;

function httpResponse(status: number, etag: string, body?: unknown): string {
  const head = `HTTP/2 ${status}\r\netag: ${etag}\r\n\r\n`;
  return body === undefined ? head : head + JSON.stringify(body);
}

beforeEach(() => {
  base = tmp("oasis-wt-");
  h = harness();
  barePath = makeRemote(base, "app");
  repoPath = join(base, "app");
  sh(base, "clone", barePath, repoPath);
  repo = {
    id: "you/app",
    workspace: "ws1",
    path: repoPath,
    check: null,
    default_branch: "main",
  };
  const ws: Workspace = {
    id: "ws1",
    name: "WS1",
    folder: base,
    archived: false,
    repos: [repo],
  };
  h.store.upsert("workspaces", "ws1", ws, "ws1");
});

afterEach(() => h.close());

describe("GithubWatcher", () => {
  it("uses conditional GETs (If-None-Match) and skips 304 Not Modified responses", async () => {
    const seenHeaders: string[] = [];
    let call = 0;
    const runner: Runner = async (args) => {
      const hIdx = args.indexOf("-H");
      if (hIdx !== -1) seenHeaders.push(args[hIdx + 1]!);
      call++;
      if (call === 1) {
        return { stdout: httpResponse(200, '"etag-1"', []), stderr: "" };
      }
      return { stdout: httpResponse(304, '"etag-1"'), stderr: "" };
    };

    const watcher = new GithubWatcher({ store: h.store, bus: h.bus, gh: new GitHub(runner), clock: fixedClock() });
    await watcher.pollOnce();
    await watcher.pollOnce();

    expect(call).toBe(2);
    expect(seenHeaders).toEqual(["If-None-Match: \"etag-1\""]);
    expect(h.states).toEqual([]);
  });

  it("seeds existing merged PRs and comments silently on first poll, then detects new human reviews and filters bots/marker", async () => {
    const start = new Date("2026-12-12T10:00:00Z");
    let now = start;
    const clock = { now: () => now };

    const wtPath = join(base, "wt-pr10");
    sh(repoPath, "worktree", "add", "-b", "feat/pr10", wtPath);

    let poll = 0;
    const runner: Runner = async (args) => {
      const path = args.at(-1)!;
      if (path.startsWith("repos/you/app/pulls?")) {
        return {
          stdout: httpResponse(200, `"p-${poll}"`, [
            { number: 10, state: "open", html_url: "https://github.com/you/app/pull/10", head: { ref: "feat/pr10", sha: "abc" } },
            { number: 9, state: "closed", merged_at: "2026-12-11T00:00:00Z", html_url: "https://github.com/you/app/pull/9", head: { ref: "feat/old", sha: "old" } },
          ]),
          stderr: "",
        };
      }
      if (path.startsWith("repos/you/app/issues/comments")) {
        const items = poll === 1
          ? [{ id: 1, user: { login: "alice", type: "User" }, body: "Old comment", issue_url: "https://api.github.com/repos/you/app/issues/10", html_url: "https://github.com/you/app/pull/10#issuecomment-1", created_at: "2026-12-12T09:00:00Z" }]
          : [
              { id: 1, user: { login: "alice", type: "User" }, body: "Old comment", issue_url: "https://api.github.com/repos/you/app/issues/10", html_url: "https://github.com/you/app/pull/10#issuecomment-1", created_at: "2026-12-12T09:00:00Z" },
              { id: 2, user: { login: "dependabot[bot]", type: "Bot" }, body: "Bot noise", issue_url: "https://api.github.com/repos/you/app/issues/10", html_url: "https://github.com/you/app/pull/10#issuecomment-2", created_at: "2026-12-12T10:01:00Z" },
              { id: 3, user: { login: "alice", type: "User" }, body: `Agent reply ${AGENT_MARKER}`, issue_url: "https://api.github.com/repos/you/app/issues/10", html_url: "https://github.com/you/app/pull/10#issuecomment-3", created_at: "2026-12-12T10:02:00Z" },
              { id: 4, user: { login: "bob", type: "User" }, body: "Please rename this helper", issue_url: "https://api.github.com/repos/you/app/issues/10", html_url: "https://github.com/you/app/pull/10#issuecomment-4", created_at: "2026-12-12T10:03:00Z" },
            ];
        return { stdout: httpResponse(200, `"ic-${poll}"`, items), stderr: "" };
      }
      if (path.startsWith("repos/you/app/pulls/comments")) {
        return { stdout: httpResponse(200, `"rc-${poll}"`, []), stderr: "" };
      }
      if (path.startsWith("repos/you/app/pulls/10/reviews")) {
        const items = poll === 1
          ? []
          : [{ id: 50, user: { login: "carol", type: "User" }, state: "CHANGES_REQUESTED", body: "Needs tests", html_url: "https://github.com/you/app/pull/10#pullrequestreview-50", submitted_at: "2026-12-12T10:04:00Z" }];
        return { stdout: httpResponse(200, `"rv-${poll}"`, items), stderr: "" };
      }
      return { stdout: httpResponse(200, '"x"', []), stderr: "" };
    };

    const watcher = new GithubWatcher({ store: h.store, bus: h.bus, gh: new GitHub(runner), clock });

    poll = 1;
    await watcher.pollOnce();
    expect(h.store.list("pr_reviews")).toEqual([]);
    expect(h.states).toEqual([]);

    now = new Date("2026-12-12T10:05:00Z");
    poll = 2;
    await watcher.pollOnce();

    const signals = h.store.list<PrReviewSignal>("pr_reviews");
    expect(signals).toHaveLength(2);
    expect(signals.map((s) => s.author).sort()).toEqual(["bob", "carol"]);
    expect(signals[0]!.path).toBe(realpathSync.native(wtPath));
    expect(h.states.filter((s) => s.entity === "pr_review")).toHaveLength(2);

    // Dismiss one signal with pr.review_ack
    const handlers = createRepoAndPrHandlers({ gh: new GitHub(runner), clock });
    const ack = handlers.find((x) => x.cmd === "pr.review_ack")!;
    await exec(h, ack as never, { id: signals[0]!.id });
    expect(h.store.list("pr_reviews")).toHaveLength(1);
    expect(h.states.some((s) => s.entity === "pr_review" && s.id === signals[0]!.id && s.value === null)).toBe(true);
  });

  it("detects external PR merge on subsequent poll and runs safe postMergeCleanup", async () => {
    const wtPath = join(base, "wt-ext");
    sh(repoPath, "worktree", "add", "-b", "feat/ext", wtPath);
    commitFile(wtPath, "ext.txt", "v1\n", "ext feat");
    sh(wtPath, "push", "-u", "origin", "feat/ext");
    const prHeadSha = sh(wtPath, "rev-parse", "HEAD");

    // Simulate merge on remote
    const other = join(base, "other-ext");
    sh(base, "clone", barePath, other);
    commitFile(other, "ext.txt", "v1\n", "squash ext (#22)");
    sh(other, "push", "origin", "main");

    let poll = 0;
    const runner: Runner = async (args) => {
      const path = args.at(-1)!;
      if (path.startsWith("repos/you/app/pulls?")) {
        if (poll === 1) {
          return {
            stdout: httpResponse(200, '"p-1"', [
              { number: 22, state: "open", html_url: "https://github.com/you/app/pull/22", head: { ref: "feat/ext", sha: prHeadSha } },
            ]),
            stderr: "",
          };
        }
        return {
          stdout: httpResponse(200, '"p-2"', [
            { number: 22, state: "closed", merged_at: "2026-12-12T10:05:00Z", html_url: "https://github.com/you/app/pull/22", head: { ref: "feat/ext", sha: prHeadSha } },
          ]),
          stderr: "",
        };
      }
      return { stdout: httpResponse(200, '"e"', []), stderr: "" };
    };

    const watcher = new GithubWatcher({ store: h.store, bus: h.bus, gh: new GitHub(runner), clock: fixedClock() });
    poll = 1;
    await watcher.pollOnce();
    poll = 2;
    await watcher.pollOnce();

    expect(sh(repoPath, "branch", "--list", "feat/ext")).toBe("");
    const pmState = h.states.find((s) => s.entity === "post_merge");
    expect(pmState).toBeDefined();
    expect((pmState!.value as { pr_number: number; default_updated: boolean }).pr_number).toBe(22);
    expect((pmState!.value as { default_updated: boolean }).default_updated).toBe(true);
  });

  it("pauses cleanly with backoff when gh is unauthenticated or offline, and resumes automatically", async () => {
    let nowMs = 1_000_000;
    const clock = { now: () => new Date(nowMs) };
    let failMode = true;
    let calls = 0;
    const logs: string[] = [];

    const runner: Runner = async () => {
      calls++;
      if (failMode) throw new CommandError("gh", ["api"], 1, "To get started with GitHub CLI, please run:  gh auth login");
      return { stdout: httpResponse(200, '"ok"', []), stderr: "" };
    };

    const watcher = new GithubWatcher({
      store: h.store,
      bus: h.bus,
      gh: new GitHub(runner),
      clock,
      pollMs: 90_000,
      log: (l) => logs.push(l),
    });

    await watcher.pollOnce();
    expect(watcher.paused).toBe(true);
    expect(calls).toBe(1);
    expect(logs).toHaveLength(1);

    // Within backoff window -> skipped without calling gh or spamming logs
    nowMs += 10_000;
    await watcher.pollOnce();
    expect(calls).toBe(1);
    expect(logs).toHaveLength(1);

    // After backoff window, gh succeeds -> resumes cleanly
    nowMs += 90_000;
    failMode = false;
    await watcher.pollOnce();
    expect(watcher.paused).toBe(false);
    expect(calls).toBe(2);
    expect(logs.some((l) => l.includes("resumed"))).toBe(true);
  });

  it("runs reviewHook only when configured, with exact env and no concurrent runs for the same PR", async () => {
    const start = new Date("2026-12-12T10:00:00Z");
    let now = start;
    const clock = { now: () => now };

    const hookCalls: { cmd: string; cwd: string; env: Record<string, string> }[] = [];
    const runHook: HookRunner = async (cmd, cwd, env) => {
      hookCalls.push({ cmd, cwd, env });
      return { exitCode: 0, output: "ok" };
    };

    let poll = 0;
    const runner: Runner = async (args) => {
      const path = args.at(-1)!;
      if (path.startsWith("repos/you/app/pulls?")) {
        return {
          stdout: httpResponse(200, `"p-${poll}"`, [
            { number: 30, state: "open", html_url: "https://github.com/you/app/pull/30", head: { ref: "feat/hook", sha: "abc" } },
          ]),
          stderr: "",
        };
      }
      if (path.startsWith("repos/you/app/issues/comments")) {
        const items = poll === 1
          ? []
          : [{ id: 99, user: { login: "alice", type: "User" }, body: "Fix typo", issue_url: "https://api.github.com/repos/you/app/issues/30", html_url: "https://github.com/you/app/pull/30#issuecomment-99", created_at: "2026-12-12T10:01:00Z" }];
        return { stdout: httpResponse(200, `"ic-${poll}"`, items), stderr: "" };
      }
      return { stdout: httpResponse(200, `"x-${poll}"`, []), stderr: "" };
    };

    // Default: no hook
    const watcherNoHook = new GithubWatcher({ store: h.store, bus: h.bus, gh: new GitHub(runner), clock, runHook });
    poll = 1;
    await watcherNoHook.pollOnce();
    now = new Date("2026-12-12T10:02:00Z");
    poll = 2;
    await watcherNoHook.pollOnce();
    expect(hookCalls).toHaveLength(0);

    // Configured hook
    poll = 0;
    now = start;
    const watcherWithHook = new GithubWatcher({
      store: h.store,
      bus: h.bus,
      gh: new GitHub(runner),
      clock,
      getReviewHook: () => "echo notify",
      runHook,
    });
    poll = 1;
    await watcherWithHook.pollOnce();
    now = new Date("2026-12-12T10:02:00Z");
    poll = 2;
    await watcherWithHook.pollOnce();
    await watcherWithHook.whenIdle();

    expect(hookCalls).toHaveLength(1);
    expect(hookCalls[0]!.cmd).toBe("echo notify");
    expect(hookCalls[0]!.cwd).toBe(repoPath);
    expect(hookCalls[0]!.env).toEqual({
      OASIS_PR_NUMBER: "30",
      OASIS_PR_BRANCH: "feat/hook",
      OASIS_REPO: "you/app",
      OASIS_WORKSPACE: "ws1",
      OASIS_PR_URL: "https://github.com/you/app/pull/30",
      OASIS_COMMENT_URL: "https://github.com/you/app/pull/30#issuecomment-99",
      OASIS_COMMENT_AUTHOR: "alice",
      OASIS_COMMENT_BODY: "Fix typo",
      OASIS_AGENT_MARKER: AGENT_MARKER,
    });
  });

  it("polls comments and reviews even when /pulls returns 304 Not Modified", async () => {
    const start = new Date("2026-12-12T10:00:00Z");
    let now = start;
    const clock = { now: () => now };

    let poll = 0;
    const runner: Runner = async (args) => {
      const path = args.at(-1)!;
      if (path.startsWith("repos/you/app/pulls?")) {
        if (poll === 1) {
          return {
            stdout: httpResponse(200, '"p-1"', [
              { number: 55, state: "open", html_url: "https://github.com/you/app/pull/55", head: { ref: "feat/cached", sha: "abc" } },
            ]),
            stderr: "",
          };
        }
        return { stdout: httpResponse(304, '"p-1"'), stderr: "" };
      }
      if (path.startsWith("repos/you/app/issues/comments")) {
        const items = poll === 1
          ? []
          : [{ id: 501, user: { login: "alice", type: "User" }, body: "New comment on 304 pulls", issue_url: "https://api.github.com/repos/you/app/issues/55", html_url: "https://github.com/you/app/pull/55#issuecomment-501", created_at: "2026-12-12T10:01:00Z" }];
        return { stdout: httpResponse(200, `"ic-${poll}"`, items), stderr: "" };
      }
      return { stdout: httpResponse(200, '"e"', []), stderr: "" };
    };

    const watcher = new GithubWatcher({ store: h.store, bus: h.bus, gh: new GitHub(runner), clock });
    poll = 1;
    await watcher.pollOnce();
    now = new Date("2026-12-12T10:02:00Z");
    poll = 2;
    await watcher.pollOnce();

    const signals = h.store.list<PrReviewSignal>("pr_reviews");
    expect(signals).toHaveLength(1);
    expect(signals[0]!.pr_number).toBe(55);
    expect(signals[0]!.excerpt).toBe("New comment on 304 pulls");
  });

  it("does not block pollOnce on slow reviewHook and prevents concurrent runs for the same PR", async () => {
    const start = new Date("2026-12-12T10:00:00Z");
    let now = start;
    const clock = { now: () => now };

    let releaseHook!: () => void;
    const hookGate = new Promise<void>((r) => { releaseHook = r; });
    let hookStarts = 0;
    const runHook: HookRunner = async () => {
      hookStarts++;
      await hookGate;
      return { exitCode: 0, output: "ok" };
    };

    let poll = 0;
    const runner: Runner = async (args) => {
      const path = args.at(-1)!;
      if (path.startsWith("repos/you/app/pulls?")) {
        return {
          stdout: httpResponse(200, `"p-${poll}"`, [
            { number: 60, state: "open", html_url: "https://github.com/you/app/pull/60", head: { ref: "feat/nb", sha: "abc" } },
          ]),
          stderr: "",
        };
      }
      if (path.startsWith("repos/you/app/issues/comments")) {
        const items = poll === 1
          ? []
          : poll === 2
            ? [{ id: 601, user: { login: "alice", type: "User" }, body: "First", issue_url: "https://api.github.com/repos/you/app/issues/60", html_url: "u1", created_at: "2026-12-12T10:01:00Z" }]
            : [{ id: 602, user: { login: "bob", type: "User" }, body: "Second", issue_url: "https://api.github.com/repos/you/app/issues/60", html_url: "u2", created_at: "2026-12-12T10:02:00Z" }];
        return { stdout: httpResponse(200, `"ic-${poll}"`, items), stderr: "" };
      }
      return { stdout: httpResponse(200, `"x-${poll}"`, []), stderr: "" };
    };

    const watcher = new GithubWatcher({ store: h.store, bus: h.bus, gh: new GitHub(runner), clock, getReviewHook: () => "slow-hook", runHook });
    poll = 1;
    await watcher.pollOnce();

    now = new Date("2026-12-12T10:01:30Z");
    poll = 2;
    await watcher.pollOnce(); // must return without waiting for hookGate
    expect(hookStarts).toBe(1);

    now = new Date("2026-12-12T10:02:30Z");
    poll = 3;
    await watcher.pollOnce(); // same PR still has active hook -> skipped
    expect(hookStarts).toBe(1);

    releaseHook();
    await watcher.whenIdle();
  });
});
