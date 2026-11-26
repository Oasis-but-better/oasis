// The task state machine, with scripted adapters, real temp git repos and the fake `gh`.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { oasisNote } from "../skills/skills.ts";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlanLimit, PullRequest, Task, TaskStatus, Workspace, WorkerEvent, WorkerProvider } from "../contract/index.ts";
import type { WorkerStartSpec } from "../core/index.ts";
import { GitHub } from "../github/gh.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { commitFile, exec, fakeGh, harness, makeRemote, sh, tmp, type FakeGh, type Harness } from "../github/testkit.ts";
import { fixedClock } from "../core/index.ts";
import { createLeadTools } from "../tools/index.ts";
import { createWorkerService } from "./service.ts";
import { Channel } from "./channel.ts";
import { createWorkerHandlers } from "./handlers.ts";
import { DEFAULT_LIMIT_WAIT_MS, LIMIT_RESUME_NOTE, WorkerManager, WORKER_RULES } from "./manager.ts";
import { CLAUDE_PRINT_CAPS, CLAUDE_SDK_CAPS } from "./capabilities.ts";
import { RuntimeAdapter, type AgentRuntime, type RuntimeSession, type RuntimeSink, type SessionAnswer, type SessionSpec } from "./runtime.ts";
import type { RunOutcome, WorkerRunAdapter } from "./types.ts";

interface Script {
  events?: WorkerEvent[];
  outcome?: Partial<RunOutcome>;
  /** Runs in the worktree before the events (the worker "editing files"). */
  effect?: (cwd: string) => void;
  /** The run waits for this before it ends. */
  gate?: Promise<void>;
}

class Scripted implements WorkerRunAdapter {
  calls: { kind: "start" | "send"; text: string }[] = [];
  stops: number[] = [];
  /** The model each start was given, and each `setModel`. */
  models: (string | undefined)[] = [];
  scripts: Script[] = [];
  private cwd = "";
  private run?: { channel: Channel<WorkerEvent>; done: Promise<RunOutcome> };
  private stopped = false;
  private abort: () => void = () => undefined;

  constructor(readonly provider: WorkerProvider) {}

  capabilities() {
    return CLAUDE_PRINT_CAPS;
  }

  setModel(_task: number, model: string | undefined) {
    this.models.push(model);
  }

  async start(spec: WorkerStartSpec) {
    this.models.push(spec.model);
    this.cwd = spec.cwd;
    this.begin("start", spec.brief);
  }

  /** Sessions the manager gave back after a restart. */
  restores: string[] = [];

  restore(_spec: WorkerStartSpec, session: string) {
    this.restores.push(session);
  }

  async send(_task: number, message: string) {
    this.stopped = false;
    this.begin("send", message);
  }

  async stop(task: number) {
    this.stops.push(task);
    this.stopped = true;
    this.abort();
  }

  private begin(kind: "start" | "send", text: string) {
    this.calls.push({ kind, text });
    const sc = this.scripts.shift() ?? {};
    const channel = new Channel<WorkerEvent>();
    const stop = new Promise<void>((r) => (this.abort = r));
    const done = (async (): Promise<RunOutcome> => {
      await Promise.race([sc.gate ?? Promise.resolve(), stop]);
      if (!this.stopped) {
        sc.effect?.(this.cwd);
        for (const e of sc.events ?? []) channel.push(e);
      }
      channel.close();
      return { finished: true, summary: "Did the work.", blocked: [], failed: false, stopped: this.stopped, ...sc.outcome };
    })();
    this.run = { channel, done };
  }

  events(_task: number) {
    return (this.run as { channel: Channel<WorkerEvent> }).channel;
  }

  result(_task: number) {
    return (this.run as { done: Promise<RunOutcome> }).done;
  }

  rawLog() {
    return undefined;
  }

  sessionId() {
    return "vendor-session";
  }

  async readLimits(): Promise<PlanLimit[]> {
    return [];
  }
}

let base: string;
let h: Harness;
let gh: FakeGh;
let claude: Scripted;
let codex: Scripted;
let m: WorkerManager;
let repoPath: string;
let folder: string;

const until = async (cond: () => boolean, ms = 8000): Promise<void> => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};
const edit = (file: string, text = "x\n") => (cwd: string) => writeFileSync(join(cwd, file), text);
const toolCall = (target = "a.txt"): WorkerEvent => ({ type: "tool_call", kind: "edit", target, vendor_tool: "Edit" });
const task = (id = 1) => h.store.get<Task>("tasks", String(id)) as Task;
const statuses = (id = 1): TaskStatus[] =>
  h.states.filter((s) => s.entity === "task" && s.id === String(id)).map((s) => (s.value as Task).status);
const kinds = (id = 1) => statuses(id).map((s) => s.kind).filter((k, i, a) => k !== a[i - 1]);
const log = (id = 1) => h.store.readEvents(`worker:${id}`);
const logTypes = (id = 1) => log(id).map((e) => e.type);
const cmd = (name: string, args: unknown) => exec(h, createWorkerHandlers({ manager: m }).find((x) => x.cmd === name) as never, args);

function setWorkspace(check: string | null, remote = true): void {
  const ws: Workspace = {
    id: "pebble", name: "Pebble", folder, memory: [], agent_provider: "deepseek", worker_provider: "claude-code", archived: false,
    repos: [{ id: "you/pebble-api", workspace: "pebble", path: repoPath, check, default_branch: "main" }],
  };
  h.store.upsert("workspaces", "pebble", ws, "pebble");
  if (!remote) sh(repoPath, "remote", "remove", "origin");
}

const brief = { workspace: "pebble", repo: "you/pebble-api", brief: "Add a.txt", criteria: ["a.txt exists"] };

beforeEach(() => {
  base = tmp();
  h = harness();
  gh = fakeGh(base);
  const bare = makeRemote(base, "pebble-api");
  gh.remotes.set("you/pebble-api", bare);
  folder = join(base, "pebble");
  repoPath = join(folder, "pebble-api");
  sh(base, "clone", bare, repoPath);
  commitFile(repoPath, "seed.txt", "seed\n", "seed");
  sh(repoPath, "push", "origin", "main");
  claude = new Scripted("claude-code");
  codex = new Scripted("codex");
  const agy = new Scripted("antigravity");
  m = new WorkerManager({
    store: h.store, bus: h.bus, adapters: { "claude-code": claude, codex, antigravity: agy }, gh: new GitHub(gh.run),
    setTimer: () => undefined,
  });
  setWorkspace("test -f a.txt");
});
// A drive still running after a test (a stopped task's run winding down) would write to a closed store.
afterEach(async () => {
  await Promise.race([m.idle(), new Promise((r) => setTimeout(r, 5000))]);
  h.close();
});

describe("decisions in the brief", () => {
  const userBrief = () => (log().find((e) => e.type === "message" && (e as { role?: string }).role === "user") as { text: string }).text;
  const decide = (id: string, title: string) =>
    h.store.appendEvent("agent:pebble", { type: "decision", id, workspace: "pebble", title, decision: `use ${title}`, why: "reasons" });

  it("appends active decisions after WORKER_RULES; none: the brief is unchanged", async () => {
    claude.scripts.push({ effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "T", ...brief });
    expect(userBrief()).toBe(`${oasisNote({ playbook: "feature" })}\n\nAdd a.txt\n\n${WORKER_RULES}`);
    await m.idle();
    decide("d1", "SQLite");
    decide("d2", "No ORM");
    h.store.appendEvent("agent:pebble", { type: "decision_updated", id: "d2", status: "retired", source: "ios" });
    claude.scripts.push({ effect: edit("b.txt") });
    m.enqueue({ task: 2, title: "T2", ...brief });
    const text = log(2).find((e) => e.type === "message") as { text: string };
    expect(text.text.indexOf("d1 SQLite")).toBeGreaterThan(text.text.indexOf(WORKER_RULES));
    expect(text.text).not.toContain("No ORM");
    expect(text.text).not.toContain("docs/decisions.md");
    await m.idle();
  });

  it("decisions_export asks for docs/decisions.md in the PR", async () => {
    decide("d1", "SQLite");
    h.store.upsert("settings", "global", { decisions_export: true });
    claude.scripts.push({ effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "T", ...brief });
    expect(userBrief()).toContain("docs/decisions.md");
    await m.idle();
  });
});

describe("worker model", () => {
  const withDefaults = (models: Workspace["worker_models"]) =>
    h.store.upsert("workspaces", "pebble", { ...h.store.get<Workspace>("workspaces", "pebble"), worker_models: models }, "pebble");

  it("an explicit model wins, is stored on the task, and reaches the adapter", async () => {
    withDefaults({ "claude-code": "haiku" });
    claude.scripts.push({ effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "T", ...brief, model: "opus" });
    expect(task().model).toBe("opus");
    await m.idle();
    expect(claude.models).toEqual(["opus"]);
  });

  it("falls back to the workspace default for that CLI, else passes none", async () => {
    withDefaults({ codex: "gpt-5.6-terra" });
    claude.scripts.push({ effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "T", ...brief });
    expect(task().model).toBeUndefined();
    await m.idle();
    expect(claude.models).toEqual([undefined]);
    m.enqueue({ task: 2, title: "T2", ...brief, provider: "codex" });
    expect(task(2).model).toBe("gpt-5.6-terra");
  });

  it("order: explicit, then workspace, then the Mac default, then none", () => {
    h.store.upsert("settings", "global", { worker_models: { "claude-code": "mac-model", codex: "mac-codex" } });
    m.enqueue({ task: 1, title: "T", ...brief });
    expect(task(1).model).toBe("mac-model");
    withDefaults({ "claude-code": "ws-model" });
    m.enqueue({ task: 2, title: "T2", ...brief });
    expect(task(2).model).toBe("ws-model");
    m.enqueue({ task: 3, title: "T3", ...brief, model: "explicit" });
    expect(task(3).model).toBe("explicit");
    m.enqueue({ task: 4, title: "T4", ...brief, provider: "codex" });
    expect(task(4).model).toBe("mac-codex");
    m.enqueue({ task: 5, title: "T5", ...brief, provider: "antigravity" });
    expect(task(5).model).toBeUndefined();
  });

  it("refuses a bad id", () => {
    expect(() => m.enqueue({ task: 1, title: "T", ...brief, model: "--help" })).toThrow(/bad model id/);
  });

  it("a retry with a model changes it for the next run; an empty model goes back to the workspace default", async () => {
    withDefaults({ "claude-code": "sonnet" });
    claude.scripts.push({ effect: edit("a.txt"), outcome: { finished: false, failed: true, failure: "error" } });
    m.enqueue({ task: 1, title: "T", ...brief, model: "haiku" });
    await m.idle();
    expect(task().status.kind).toBe("stuck");
    m.retry(1, undefined, "opus");
    expect(task().model).toBe("opus");
    expect(claude.models).toContain("opus");
    await m.idle();
    m.retry(1, undefined, "");
    expect(task().model).toBe("sonnet");
    await m.idle();
  });
});

describe("task lifecycle", () => {
  it("worktree, build, check, commit, PR: queued to prReady", async () => {
    claude.scripts.push({ effect: edit("a.txt"), events: [toolCall(), { type: "message", role: "assistant", text: "Done." }] });
    m.enqueue({ task: 1, title: "Add a file", ...brief });
    expect(task().status).toEqual({ kind: "queued" });
    await m.idle();

    expect(task().status).toEqual({ kind: "prReady", pr: 1 });
    expect(kinds()).toEqual(["queued", "running", "prReady"]);
    expect(statuses().filter((s) => s.kind === "running").map((s) => (s as { phase: string }).phase).filter((p, i, a) => p !== a[i - 1])).toEqual(["plan", "build", "check", "pr"]);
    expect(task().branch).toBe("task/1-add-a-file");
    const tree = join(folder, ".worktrees", "task-1");
    expect(existsSync(join(tree, "a.txt"))).toBe(true);
    expect(sh(tree, "log", "-1", "--format=%s")).toBe("Task 1: Add a file");
    expect(sh(repoPath, "branch", "--list", "task/1-add-a-file")).toContain("task/1-add-a-file");

    expect(logTypes()).toEqual(["message", "phase", "tool_call", "phase", "message", "checkpoint", "phase", "check", "phase", "pr_opened"]);
    expect(log().find((e) => e.type === "check")).toMatchObject({ command: "test -f a.txt", ok: true });
    const pr = h.store.get<PullRequest>("prs", "1") as PullRequest;
    expect(pr).toMatchObject({ task: 1, number: 100, state: "open", oasis_check: "Passed: test -f a.txt", branch: "task/1-add-a-file" });
    expect(pr.files.map((f) => f.path)).toEqual(["src/a.ts"]); // the fake gh's diff
    expect(h.states.some((s) => s.entity === "pr")).toBe(true);
    expect(h.store.readEvents("agent:pebble").map((e) => e.type)).toEqual(["worker_report"]);
    expect(gh.calls.some((c) => c.startsWith("pr create"))).toBe(true);
  });

  it("the worker's .oasis-pr/body.md becomes the PR body with its screenshots attached; it is never committed", async () => {
    setWorkspace(null);
    const writeBody = (text: string) => (cwd: string) => {
      writeFileSync(join(cwd, "a.txt"), text);
      mkdirSync(join(cwd, ".oasis-pr"), { recursive: true });
      writeFileSync(join(cwd, ".oasis-pr", "shot.png"), "png");
      writeFileSync(join(cwd, ".oasis-pr", "body.md"), `## What\n${text}\n\n![The pill](./shot.png)\n![gone](./missing.png)`);
    };
    claude.scripts.push({ effect: writeBody("one") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    const tree = join(folder, ".worktrees", "task-1");
    const create = gh.calls.find((c) => c.startsWith("pr create")) ?? "";
    expect(create).toContain("--body-file .pr-body.md --attach ./shot.png");
    expect(create).not.toContain("missing.png");
    expect(readFileSync(join(tree, ".oasis-pr", ".pr-body.md"), "utf8")).toContain("Opened by Oasis from task 1.");
    expect(sh(tree, "show", "--name-only", "--format=", "HEAD")).not.toContain(".oasis-pr");
    expect(sh(tree, "status", "--porcelain")).toBe("");
    expect((log()[0] as { text: string }).text).toContain(".oasis-pr/body.md");
    expect(h.store.get<PullRequest>("prs", "1")).toMatchObject({ body: expect.stringContaining("## What\none"), base: "main", url: expect.stringContaining("/pull/") });
    const shots = () => log().filter((e) => e.type === "evidence") as unknown as { caption: string; name: string; batch: string; file?: string }[];
    expect(shots()).toEqual([expect.objectContaining({ kind: "screenshot", caption: "The pill", name: "shot.png" })]);
    expect(shots()[0]?.file).toBeUndefined(); // "png" is not an image: no preview, still listed

    // A push with the same description leaves the PR body alone.
    claude.scripts.push({ effect: edit("b.txt") });
    await cmd("pr.request_changes", { pr: 1, note: "More." });
    await m.idle();
    expect(gh.calls.filter((c) => c.startsWith("pr edit"))).toEqual([]);

    // A new description is sent again.
    claude.scripts.push({ effect: writeBody("two") });
    await cmd("pr.request_changes", { pr: 1, note: "Update the description." });
    await m.idle();
    expect(gh.calls.filter((c) => c.startsWith("pr edit"))).toEqual([expect.stringContaining("--body-file .pr-body.md --attach ./shot.png")]);
    expect(shots()).toHaveLength(2); // the unchanged push logged none
    expect(shots()[1]?.batch).not.toBe(shots()[0]?.batch);
    expect(h.store.get<PullRequest>("prs", "1")?.body).toContain("two");
  });

  it("a branch that exists only on the remote is continued, and its open PR is adopted, not opened again", async () => {
    setWorkspace(null);
    sh(repoPath, "checkout", "-b", "feature/x");
    commitFile(repoPath, "theirs.txt", "theirs\n", "their work");
    sh(repoPath, "push", "origin", "feature/x");
    sh(repoPath, "checkout", "main");
    sh(repoPath, "branch", "-D", "feature/x");
    gh.prs.set(77, { repo: "you/pebble-api", branch: "feature/x" });
    claude.scripts.push({ effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "Continue", ...brief, branch: "feature/x" });
    await m.idle();
    const tree = join(folder, ".worktrees", "task-1");
    expect(existsSync(join(tree, "theirs.txt"))).toBe(true);
    expect(gh.calls.some((c) => c.startsWith("pr create"))).toBe(false);
    expect(h.store.get<PullRequest>("prs", "1")).toMatchObject({ number: 77, branch: "feature/x" });
    expect(sh(gh.remotes.get("you/pebble-api")!, "log", "--format=%s", "feature/x")).toContain("their work");
  });

  it("a failed check sends the output back; the next pass goes through", async () => {
    setWorkspace("test -f ok.txt || (echo 'ok.txt is missing' >&2; exit 1)");
    claude.scripts.push({ effect: edit("a.txt"), events: [toolCall()] }, { effect: edit("ok.txt") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(kinds()).toContain("retrying");
    expect(statuses().find((s) => s.kind === "retrying")).toEqual({ kind: "retrying", attempt: 1 });
    expect(claude.calls).toHaveLength(2);
    expect(claude.calls[1]?.kind).toBe("send");
    expect(claude.calls[1]?.text).toContain("ok.txt is missing");
    expect(logTypes()).toContain("retry");
    expect(log().filter((e) => e.type === "check").map((e) => (e as { ok: boolean }).ok)).toEqual([false, true]);
    expect(task().status.kind).toBe("prReady");
  });

  it("the plan task's own check wins over the repo's; the brief carries the worker rules", async () => {
    setWorkspace("false");
    claude.scripts.push({ effect: edit("a.txt"), events: [toolCall()] });
    m.enqueue({ task: 1, title: "T", ...brief, check: "test -f a.txt" });
    await m.idle();
    expect(task().check_command).toBe("test -f a.txt");
    expect(log().find((e) => e.type === "check")).toMatchObject({ command: "test -f a.txt", ok: true });
    expect(task().status.kind).toBe("prReady");
    expect((log()[0] as { text: string }).text).toContain("Run every command in the foreground");
  });

  it("the third failed check makes the task stuck", async () => {
    setWorkspace("false");
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status).toEqual({ kind: "stuck", reason: "3 failed checks: false" });
    expect(claude.calls).toHaveLength(3);
    expect(log().filter((e) => e.type === "retry")).toHaveLength(2);
    expect(h.store.readEvents("agent:pebble").map((e) => e.type)).toContain("worker_report");
    // The user retries: back in line, worker resumes.
    claude.scripts.length = 0;
    setWorkspace(null);
    await cmd("task.retry", { task: 1, note: "try once more" });
    await m.idle();
    expect(task().status.kind).toBe("prReady");
  });

  it("a repo with no check skips the check step", async () => {
    setWorkspace(null);
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(logTypes()).not.toContain("check");
    expect(h.store.get<PullRequest>("prs", "1")?.oasis_check).toBe("No check set");
  });

  it("a worker that ends without a result is stuck", async () => {
    claude.scripts.push({ outcome: { finished: false } });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status).toEqual({ kind: "stuck", reason: "The worker ended without a result" });
  });

  it("a workspace with no remote ends at a reviewed branch, with files from git", async () => {
    setWorkspace(null, false);
    claude.scripts.push({ effect: edit("a.txt", "one\ntwo\n") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    const pr = h.store.get<PullRequest>("prs", "1") as PullRequest;
    expect(pr.number).toBeUndefined();
    expect(pr.files).toEqual([{ path: "a.txt", added: 2, removed: 0 }]);
    expect(gh.calls.filter((c) => c.startsWith("pr "))).toEqual([]);
    expect(task().status).toEqual({ kind: "prReady", pr: 1 });
  });
});

describe("slots and plan limits", () => {
  it("runs at most max_workers at once and starts the next when one ends", async () => {
    setWorkspace(null);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    claude.scripts.push({ gate }, {});
    h.store.upsert("settings", SETTINGS_ID, { max_workers: 1 });
    m.enqueue({ task: 1, title: "One", ...brief });
    m.enqueue({ task: 2, title: "Two", ...brief });
    await until(() => task(1).status.kind === "running");
    expect(task(2).status).toEqual({ kind: "queued" });
    release();
    await m.idle();
    expect(task(1).status.kind).toBe("prReady");
    expect(task(2).status.kind).toBe("prReady");
  });

  it("defaults to 3 slots and the number is settable", async () => {
    setWorkspace(null);
    expect(m.maxWorkers()).toBe(3);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    claude.scripts.push({ gate }, { gate }, { gate }, { gate });
    for (const id of [1, 2, 3, 4]) m.enqueue({ task: id, title: `T${id}`, ...brief });
    await until(() => [1, 2, 3].every((i) => task(i).status.kind === "running"));
    expect(task(4).status.kind).toBe("queued");
    m.setMaxWorkers(4);
    await until(() => task(4).status.kind === "running");
    release();
    await m.idle();
    expect(() => m.setMaxWorkers(0)).toThrow();
  }, 30_000);

  it("queues a task while its provider's window is at 95%, and starts it after the limit clears", async () => {
    setWorkspace(null);
    const limit = (used: number): PlanLimit => ({
      provider: "claude-code", windows: [{ window: "5h", used, resets_at: "2999-01-01T00:00:00.000Z" }], read_at: "2026-11-21T00:00:00Z",
    });
    h.store.upsert("limits", "claude-code", limit(0.96));
    m.enqueue({ task: 1, title: "T", ...brief });
    await new Promise((r) => setTimeout(r, 50));
    expect(task().status).toEqual({ kind: "queued" });
    expect(claude.calls).toHaveLength(0);
    h.store.upsert("limits", "claude-code", limit(0.4));
    m.pump();
    await m.idle();
    expect(task().status.kind).toBe("prReady");
  });

  it("a rate-limit failure parks the task until the vendor's reset, then resumes the same session", async () => {
    setWorkspace(null);
    const timers: { fn: () => void; ms: number }[] = [];
    const clock = fixedClock("2026-11-21T00:00:00.000Z");
    m = new WorkerManager({
      store: h.store, bus: h.bus, adapters: { "claude-code": claude, codex, antigravity: new Scripted("antigravity") }, gh: new GitHub(gh.run),
      setTimer: (fn, ms) => void timers.push({ fn, ms }), clock,
    });
    claude.scripts.push({
      events: [{ type: "provider_error", provider: "claude-code", code: "rate_limit", resets_at: "2026-11-21T01:00:00.000Z", branch_saved: true }],
      outcome: { finished: false, failed: true, failure: "rate_limit" },
    });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status).toEqual({ kind: "waitingLimit", resume_at: "2026-11-21T01:00:00.000Z" });
    expect(existsSync(join(folder, ".worktrees", "task-1"))).toBe(true);
    // A note while parked waits for the run after the reset.
    m.resume(1, "also check b");
    expect(claude.calls).toHaveLength(1);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(3_601_000);
    // Fired early (a long wait is split into timers of at most ~24.8 days): it arms again.
    timers[0]!.fn();
    expect(timers).toHaveLength(2);
    expect(task().status.kind).toBe("waitingLimit");
    clock.advance(3_600_000);
    timers[1]!.fn();
    await new Promise((r) => setTimeout(r, 20));
    await m.idle();
    expect(kinds()).toEqual(["queued", "running", "waitingLimit", "queued", "running", "prReady"]);
    expect(claude.calls.map((c) => c.kind)).toEqual(["start", "send"]);
    expect(claude.calls[1]!.text).toContain(LIMIT_RESUME_NOTE);
    expect(claude.calls[1]!.text).toContain("also check b");
  });

  it("with no reset named, a limit stop waits for a full window of the worker CLI's rows, else 15 minutes", async () => {
    setWorkspace(null);
    const row = (used: number): PlanLimit => ({
      provider: "claude-code", windows: [{ window: "5h", used, resets_at: "2999-02-01T00:00:00.000Z" }], read_at: "2026-11-21T00:00:00Z",
    });
    // The window fills while the run goes on.
    claude.scripts.push({
      effect: () => {
        h.store.upsert("limits", "claude-code", row(1));
      },
      outcome: { finished: false, failed: true, failure: "rate_limit" },
    });
    m.enqueue({ task: 1, title: "T", ...brief, provider: "claude-code" });
    await m.idle();
    expect(task().status).toEqual({ kind: "waitingLimit", resume_at: "2999-02-01T00:00:00.000Z" });
    // A window that is not full says nothing about when the limit lifts: the 15 minute default.
    h.store.upsert("limits", "claude-code", row(0.3));
    claude.scripts.push({ outcome: { finished: false, failed: true, failure: "rate_limit" } });
    m.retry(1);
    await m.idle();
    const st = task().status as { kind: string; resume_at: string };
    expect(st.kind).toBe("waitingLimit");
    expect(Date.parse(st.resume_at) - Date.now()).toBeGreaterThan(DEFAULT_LIMIT_WAIT_MS - 60_000);
    expect(Date.parse(st.resume_at) - Date.now()).toBeLessThan(DEFAULT_LIMIT_WAIT_MS + 60_000);
  });

  it("a stopped task stays stopped when its limit timer fires; restart re-arms a parked task", async () => {
    setWorkspace(null);
    h.store.upsert("tasks", "1", { id: 1, workspace: "pebble", title: "T", branch: "", check_command: "", status: { kind: "waitingLimit", resume_at: "2000-01-01T00:00:00.000Z" }, turn: 1, criteria: [], provider: "claude-code" }, "pebble");
    const timers: (() => void)[] = [];
    m = new WorkerManager({
      store: h.store, bus: h.bus, adapters: { "claude-code": claude, codex, antigravity: new Scripted("antigravity") }, gh: new GitHub(gh.run),
      setTimer: (fn) => void timers.push(fn),
    });
    m.recover();
    expect(timers).toHaveLength(1);
    await m.stopTask(1);
    timers[0]!();
    expect(task().status).toEqual({ kind: "stopped" });
  });

  it("an expired login makes the task stuck and wakes the lead", async () => {
    claude.scripts.push({ outcome: { finished: false, failed: true, failure: "auth" } });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status).toEqual({ kind: "stuck", reason: "Claude Code needs you to sign in again" });
    expect(h.store.readEvents("agent:pebble").map((e) => e.type)).toEqual(["worker_report"]);
  });
});

describe("checkpoints", () => {
  it("logs one checkpoint per run, diffs a run, and reverts only when the task is not running", async () => {
    setWorkspace(null);
    claude.scripts.push({ effect: edit("a.txt", "one\n") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    const cps = log().filter((e) => e.type === "checkpoint") as unknown as { run: number; ref: string }[];
    expect(cps.map((c) => [c.run, c.ref])).toEqual([[1, "refs/oasis/local/pebble/task-1/run-1"]]);
    expect((await m.runDiff(1, 1)).files.map((f) => f.path)).toEqual(["a.txt"]);
    // A second run edits again; revert goes back to run 1.
    claude.scripts.push({ effect: edit("a.txt", "two\n") });
    m.resume(1, "change it");
    await m.idle();
    const tree = join(folder, ".worktrees", "task-1");
    expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("two\n");
    await m.revert(1, 1, "ios");
    expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("one\n");
    expect(log().at(-1)).toMatchObject({ type: "reverted", run: 1, source: "ios", saved: expect.stringMatching(/^refs\/oasis\/local\/pebble\/task-1\/before-revert-1-\d+$/) });
    m.setStatus(1, { kind: "running", phase: "build" });
    await expect(m.revert(1, 1)).rejects.toThrow(/running/);
  });
});

describe("revert, restart and checkpoint refs", () => {
  const finish = async (): Promise<void> => {
    setWorkspace(null);
    claude.scripts.push({ effect: edit("a.txt", "one\n") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
  };
  const fresh = (clock = fixedClock("2026-11-21T00:00:00.000Z")) =>
    new WorkerManager({
      store: h.store, bus: h.bus, adapters: { "claude-code": claude, codex, antigravity: new Scripted("antigravity") }, gh: new GitHub(gh.run),
      setTimer: () => undefined, clock,
    });

  it("refuses a revert while the task is queued", async () => {
    await finish();
    m.setStatus(1, { kind: "queued" });
    await expect(m.revert(1, 1)).rejects.toThrow(/about to run/);
  });

  it("starts no run during a revert: a message waits and goes out after it, with the note", async () => {
    await finish();
    claude.scripts.push({ effect: edit("a.txt", "two\n") });
    const reverting = m.revert(1, 1);
    m.resume(1, "go on");
    expect(claude.calls).toHaveLength(1);
    await reverting;
    await m.idle();
    expect(claude.calls).toHaveLength(2);
    expect(claude.calls[1]!.text).toContain("go on");
    expect(claude.calls[1]!.text).toContain("put this worktree back");
  });

  it("the revert note survives a daemon restart until a run has seen it", async () => {
    await finish();
    await m.revert(1, 1);
    const m2 = fresh();
    claude.scripts.push({});
    m2.resume(1, "continue");
    await m2.idle();
    expect(claude.calls.at(-1)!.text).toContain("put this worktree back");
  });

  it("a task parked on a limit resumes its vendor session after a restart", async () => {
    setWorkspace(null);
    claude.scripts.push({ effect: edit("a.txt", "one\n"), outcome: { finished: false, failed: true, failure: "rate_limit" } });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status.kind).toBe("waitingLimit");
    expect(log().find((e) => e.type === "checkpoint")).toMatchObject({ session: "vendor-session" });
    const m2 = fresh(fixedClock("2999-01-01T00:00:00.000Z"));
    m2.recover();
    m2.resumeFromLimit(1);
    await new Promise((r) => setTimeout(r, 50));
    await m2.idle();
    expect(claude.restores).toEqual(["vendor-session"]);
    expect(claude.calls.map((c) => c.kind)).toEqual(["start", "send"]);
  });

  it("a merged task's checkpoint refs are pruned", async () => {
    await finish();
    expect(sh(repoPath, "for-each-ref", "refs/oasis/")).toContain("refs/oasis/local/pebble/task-1/run-1");
    h.bus.emit("state", { entity: "task", id: "1", value: { ...task(), status: { kind: "merged", pr: 1 } } });
    await until(() => sh(repoPath, "for-each-ref", "refs/oasis/").trim() === "");
  });
});

describe("approvals", () => {
  const blockedRun = (command: string): Script => ({
    effect: edit("a.txt"),
    events: [{ type: "approval_needed", call: "c1", command, reason: "sandbox refused it", tried: ["other way"] }],
    outcome: { blocked: [{ command, reason: "sandbox refused it", call: "c1" }] },
  });

  it("waits on a blocked command; Allow once runs it in the worktree, then resumes the worker", async () => {
    setWorkspace(null);
    claude.scripts.push(blockedRun("touch allowed.marker"), {});
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status).toEqual({ kind: "waiting", command: "touch allowed.marker" });
    expect(claude.calls).toHaveLength(1);
    const tree = join(folder, ".worktrees", "task-1");
    expect(existsSync(join(tree, "allowed.marker"))).toBe(false);

    await cmd("approval.allow", { task: 1, call: "c1" });
    await m.idle();
    expect(existsSync(join(tree, "allowed.marker"))).toBe(true);
    expect(claude.calls[1]?.kind).toBe("send");
    expect(claude.calls[1]?.text).toContain("allowed this command once");
    expect(claude.calls[1]?.text).toContain("Exit code: 0");
    expect(log().find((e) => e.type === "tool_result" && (e as { call?: string }).call === "c1")).toMatchObject({ ok: true });
    expect(kinds()).toContain("waiting");
    expect(task().status.kind).toBe("prReady");
  });

  it("a deny note becomes the worker's next message", async () => {
    setWorkspace(null);
    claude.scripts.push(blockedRun("sudo rm -rf /"), {});
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    await cmd("approval.deny", { task: 1, call: "c1", note: "Do not delete anything; stub it out." });
    await m.idle();
    expect(claude.calls[1]).toEqual({ kind: "send", text: "Do not delete anything; stub it out." });
    expect(task().status.kind).toBe("prReady");
  });

  it("an answer sent with the lead's own card id reaches the worker's approval and tells the lead", async () => {
    setWorkspace(null);
    claude.scripts.push(blockedRun("touch allowed.marker"), {});
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    const told: [number, boolean][] = [];
    const h2 = createWorkerHandlers({ manager: m, onApprovalAnswered: (t, _text, ok) => told.push([t, ok]) });
    await exec(h, h2.find((x) => x.cmd === "approval.allow") as never, { task: 1, call: "lead-card-id" });
    await m.idle();
    expect(existsSync(join(folder, ".worktrees", "task-1", "allowed.marker"))).toBe(true);
    expect(log().find((e) => e.type === "tool_result" && (e as { call?: string }).call === "c1")).toMatchObject({ ok: true });
    expect(told).toEqual([[1, true]]);
  });

  it("a card survives a daemon restart; an answered card is refused", async () => {
    setWorkspace(null);
    claude.scripts.push(blockedRun("touch allowed.marker"), {});
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    // A new manager over the same store: nothing in memory from the run that asked.
    const after = new WorkerManager({ store: h.store, bus: h.bus, adapters: { "claude-code": claude, codex }, gh: new GitHub(gh.run), setTimer: () => undefined });
    const h2 = createWorkerHandlers({ manager: after });
    await exec(h, h2.find((x) => x.cmd === "approval.allow") as never, { task: 1, call: "c1" });
    await after.idle();
    expect(existsSync(join(folder, ".worktrees", "task-1", "allowed.marker"))).toBe(true);
    await expect(exec(h, h2.find((x) => x.cmd === "approval.allow") as never, { task: 1, call: "c1" })).rejects.toThrow(/no longer valid/);
  });

  it("rejects an answer for an approval that does not exist", async () => {
    setWorkspace(null);
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    await expect(cmd("approval.allow", { task: 1, call: "nope" })).rejects.toThrow(/no approval/);
  });
});

describe("review, handoff, stop", () => {
  async function toPrReady() {
    setWorkspace(null);
    claude.scripts.push({ effect: edit("a.txt"), events: [toolCall(), { type: "message", role: "assistant", text: "Added a.txt" }] });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status.kind).toBe("prReady");
  }

  it("a message after the PR is ready shows the task as running again, then PR ready", async () => {
    await toPrReady();
    claude.scripts.push({ effect: edit("a.txt", "redo\n") });
    m.resume(1, "You did the wrong task: redo it.");
    expect(task().status.kind).toBe("running");
    await m.idle();
    expect(kinds().slice(-3)).toEqual(["prReady", "running", "prReady"]);
    const markers = log().flatMap((e) => (e.type === "phase" && /^Worker (started|resumed)$/.test(e.summary ?? "") ? [e.summary] : []));
    expect(markers).toEqual(["Worker started", "Worker resumed"]);
  });

  it("request changes with the same provider resumes it with the note and line comments", async () => {
    await toPrReady();
    claude.scripts.push({ effect: edit("a.txt", "better\n"), events: [toolCall()] });
    await cmd("pr.request_changes", { pr: 1, note: "Use better text.", line_comments: [{ path: "a.txt", line: 1, code: "x", text: "say more" }] });
    expect(task().status.kind).toBe("changesRequested");
    await m.idle();
    expect(claude.calls[1]?.text).toBe("Use better text.\n\nLine comments:\n- a.txt:1 (`x`): say more");
    expect(statuses().some((s) => s.kind === "changesRequested")).toBe(true);
    expect(logTypes()).toContain("pr_updated");
    expect(task().status).toEqual({ kind: "prReady", pr: 1 });
    expect(sh(join(folder, ".worktrees", "task-1"), "log", "-1", "--format=%s")).toBe("Task 1: T");
  });

  it("request changes with another provider is a handoff: a new session in the same transcript", async () => {
    await toPrReady();
    codex.scripts.push({ effect: edit("b.txt"), events: [toolCall("b.txt")] });
    await cmd("pr.request_changes", { pr: 1, note: "Also add b.txt.", provider: "codex" });
    await until(() => codex.calls.length > 0);
    await m.idle();
    expect(codex.calls).toHaveLength(1);
    expect(codex.calls[0]?.kind).toBe("start");
    const b = codex.calls[0]?.text ?? "";
    expect(b).toContain("Add a.txt"); // the original brief
    expect(b).toContain("Did the work."); // summary of the old session
    expect(b).toContain("## git diff main...task/1-t");
    expect(b).toContain("+x");
    expect(b).toContain("## Review note\n\nAlso add b.txt.");
    expect(log().find((e) => e.type === "phase" && (e as { summary: string }).summary === "Session 2 · Codex")).toMatchObject({ provider: "codex" });
    expect(task().provider).toBe("codex");
    expect(task().status.kind).toBe("prReady");
  });

  it("task.stop kills the worker and keeps the branch", async () => {
    setWorkspace("test -f never");
    const gate = new Promise<void>(() => undefined);
    claude.scripts.push({ gate, effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await until(() => task().status.kind === "running" && claude.calls.length > 0);
    await cmd("task.stop", { task: 1 });
    await m.idle();
    expect(claude.stops).toEqual([1]);
    expect(task().status).toEqual({ kind: "stopped" });
    expect(logTypes()).not.toContain("check");
    expect(sh(repoPath, "branch", "--list", "task/1-t")).toContain("task/1-t");
  });

  it("a rebase conflict goes back to the worker", async () => {
    await toPrReady();
    claude.scripts.push({});
    m.onRebaseConflict({ task: 1, branch: "task/1-t", detail: "CONFLICT (content): a.txt" });
    await m.idle();
    expect(claude.calls[1]?.text).toContain("git rebase origin/main");
    expect(log().some((e) => e.type === "message" && (e as { text: string }).text.includes("conflicted"))).toBe(true);
  });

  it("a note while the worker runs is delivered with the next message", async () => {
    setWorkspace(null);
    let release!: () => void;
    claude.scripts.push({ gate: new Promise<void>((r) => (release = r)) }, {});
    m.enqueue({ task: 1, title: "T", ...brief });
    await until(() => task().status.kind === "running" && claude.calls.length > 0);
    await cmd("task.note", { task: 1, text: "also mention the date" });
    release();
    await m.idle();
    expect(claude.calls[1]).toEqual({ kind: "send", text: "also mention the date" });
  });

  it("recover marks live runs stuck and re-queues queued tasks", async () => {
    setWorkspace(null);
    const mk = (id: number, status: TaskStatus): void =>
      h.store.upsert("tasks", String(id), { id, workspace: "pebble", title: "x", branch: "", check_command: "", status, turn: 0, criteria: [], provider: "claude-code" } satisfies Task, "pebble");
    mk(7, { kind: "running", phase: "build" });
    mk(8, { kind: "retrying", attempt: 1 });
    m.recover();
    expect(task(7).status.kind).toBe("stuck");
    expect(task(8).status.kind).toBe("stuck");
  });
});

describe("worker service through the lead's tools", () => {
  const plan = (started: boolean) =>
    h.store.upsert("plans", "p1", { id: "p1", workspace: "pebble", version: 1, started, tasks: [{ title: "Add a file", repo: "you/pebble-api", criteria: ["a.txt exists"] }] }, "pebble");
  const lead = () => {
    const svc = createWorkerService({ manager: m, store: h.store });
    const { tools } = createLeadTools({ workers: svc, handlers: [], bus: h.bus });
    const by = Object.fromEntries(tools.map((t) => [t.name, t]));
    const ctx = { workspace: "pebble", session: "agent:pebble" as const, call: "c1", store: h.store, clock: fixedClock() };
    return { svc, by, ctx };
  };
  const startArgs = { task: 1, title: "Add a file", repo: "you/pebble-api", branch: "task/lead-chosen", provider: "claude-code" };

  it("oasis.start_worker refuses without a started plan, then starts the worker on the lead's branch", async () => {
    const { by, ctx } = lead();
    plan(false);
    const no = await by["oasis.start_worker"]?.run(startArgs, ctx);
    expect(no).toMatchObject({ ok: false });
    expect(no?.preview).toMatch(/no started plan/);
    plan(true);
    claude.scripts.push({ effect: edit("a.txt") });
    const r = await by["oasis.start_worker"]?.run(startArgs, ctx);
    expect(r?.ok).toBe(true);
    await m.idle();
    expect(task().branch).toBe("task/lead-chosen");
    expect(task().criteria).toEqual([{ text: "a.txt exists", done: false }]);
    expect(claude.calls[0]?.text).toContain("1. a.txt exists");
    expect(task().status.kind).toBe("prReady");
    expect((await by["oasis.start_worker"]?.run(startArgs, ctx))?.preview).toMatch(/task 1 already works on branch task\/lead-chosen/);
    // Task ids are global: another workspace's plan task 1 gets the next free id.
    h.store.upsert("tasks", "1", { ...task(), workspace: "other" }, "other");
    claude.scripts.push({ effect: edit("a.txt") });
    const again = await by["oasis.start_worker"]?.run(startArgs, ctx);
    expect(again?.preview).toMatch(/^Task 2 \(plan task 1\)/);
    expect((await by["oasis.start_worker"]?.run({ ...startArgs, task: 2, repo: "x/none" }, ctx))?.ok).toBe(false);
  });

  it("oasis.start_worker reads the plan started last, not the highest version across plans", async () => {
    const { by, ctx } = lead();
    h.store.upsert("plans", "old@2", { id: "old", workspace: "pebble", version: 2, started: true, started_at: "2026-11-22T10:00:00.000Z", tasks: [{ title: "Old", repo: "you/pebble-api", criteria: ["old criterion"] }] }, "pebble");
    h.store.upsert("plans", "new@1", { id: "new", workspace: "pebble", version: 1, started: true, started_at: "2026-11-23T10:00:00.000Z", tasks: [{ title: "New", repo: "you/pebble-api", criteria: ["new criterion"] }] }, "pebble");
    claude.scripts.push({ effect: edit("a.txt") });
    expect((await by["oasis.start_worker"]?.run(startArgs, ctx))?.ok).toBe(true);
    await m.idle();
    expect(task().criteria).toEqual([{ text: "new criterion", done: false }]);
  });

  it("a plan task's playbook reaches the task and the worker's Oasis note; an unknown playbook is refused", async () => {
    const { by, ctx } = lead();
    h.store.upsert("plans", "p@1", { id: "p", workspace: "pebble", version: 1, started: true, started_at: "2026-11-23T10:00:00.000Z", tasks: [{ title: "Fix", repo: "you/pebble-api", playbook: "bugfix", criteria: ["fixed"] }] }, "pebble");
    claude.scripts.push({ effect: edit("a.txt") });
    expect((await by["oasis.start_worker"]?.run(startArgs, ctx))?.ok).toBe(true);
    await m.idle();
    expect(task().playbook).toBe("bugfix");
    expect(claude.calls[0]?.text).toContain("~/.oasis/skills/playbooks/bugfix/SKILL.md");
    const bad = await by["oasis.propose_plan"]?.run({ id: "q", tasks: [{ title: "x", repo: "you/pebble-api", playbook: "yolo", criteria: ["c"] }] }, ctx);
    expect(bad?.ok).toBe(false);
  });

  it("list, read, check, message, evidence and stop answer for the workspace's tasks only", async () => {
    const { svc } = lead();
    plan(true);
    claude.scripts.push({ effect: edit("a.txt"), events: [toolCall(), { type: "message", role: "assistant", text: "Added it." }] });
    expect((await svc.start("pebble", startArgs as never)).ok).toBe(true);
    await m.idle();
    expect((await svc.listTasks("pebble")).text).toBe("1 | Add a file | prReady (PR 1)");
    expect((await svc.listTasks("other")).text).toBe("No tasks yet");
    const read = await svc.readTask("pebble", 1);
    expect(read.text).toContain("Status: prReady (PR 1)");
    expect(read.text).toContain("edit a.txt");
    expect((await svc.readTask("other", 1)).ok).toBe(false);
    expect(await svc.runCheck("pebble", 1)).toMatchObject({ ok: true, text: expect.stringContaining("Passed: test -f a.txt") });
    expect((await svc.readEvidence("pebble", 1)).text).toContain("Check passed: test -f a.txt");
    expect((await svc.readEvidence("other", 1)).ok).toBe(false);
    claude.scripts.push({});
    expect((await svc.message("pebble", { task: 1, brief_add: "Mention the date.", criteria_add: ["has a date"] })).ok).toBe(true);
    await m.idle();
    expect(claude.calls.at(-1)?.text).toContain("Mention the date.");
    expect(claude.calls.at(-1)?.text).toContain("- has a date");
    expect(task().criteria.map((c) => c.text)).toEqual(["a.txt exists", "has a date"]);
    expect((await svc.stop("other", 1)).ok).toBe(false);
    expect((await svc.stop("pebble", 1)).ok).toBe(true);
    expect(task().status).toEqual({ kind: "stopped" });
  });

  it("handoff moves the task to another provider", async () => {
    const { svc } = lead();
    plan(true);
    claude.scripts.push({ effect: edit("a.txt") });
    await svc.start("pebble", startArgs as never);
    await m.idle();
    codex.scripts.push({ effect: edit("b.txt") });
    expect((await svc.handoff("pebble", { task: 1, to: "codex", note: "finish up" })).ok).toBe(true);
    await until(() => codex.calls.length > 0);
    await m.idle();
    expect(task().provider).toBe("codex");
    expect(codex.calls[0]?.text).toContain("finish up");
  });
});

describe("Allow once", () => {
  async function waitingOn(command: string) {
    setWorkspace(null);
    claude.scripts.push({
      effect: edit("a.txt"),
      events: [{ type: "approval_needed", call: "c1", command, reason: "refused", tried: [] }],
      outcome: { blocked: [{ command, reason: "refused", call: "c1" }] },
    }, {});
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status.kind).toBe("waiting");
  }

  it("runs with the allowlisted environment only", async () => {
    process.env.OASIS_LEAK_TEST = "leak";
    try {
      await waitingOn('echo "[$OASIS_LEAK_TEST]" > env.out');
      await cmd("approval.allow", { task: 1, call: "c1" });
      await m.idle();
      expect(readFileSync(join(folder, ".worktrees", "task-1", "env.out"), "utf8").trim()).toBe("[]");
    } finally {
      delete process.env.OASIS_LEAK_TEST;
    }
  });

  it("refuses a command that differs from the card, and an approval it never showed", async () => {
    await waitingOn("touch card.marker");
    await expect(m.runAllowed(1, "touch other.marker", "c1")).rejects.toThrow(/changed since the card/);
    await expect(m.runAllowed(1, "touch card.marker", "nope")).rejects.toThrow(/no longer valid/);
    const tree = join(folder, ".worktrees", "task-1");
    expect(existsSync(join(tree, "other.marker"))).toBe(false);
    expect((await m.runAllowed(1, "touch card.marker", "c1")).code).toBe(0);
    expect(existsSync(join(tree, "card.marker"))).toBe(true);
  });

  it("a command past its timeout is killed with its process group", async () => {
    await waitingOn("sleep 1");
    const fast = new WorkerManager({
      store: h.store, bus: h.bus, adapters: { "claude-code": claude, codex, antigravity: new Scripted("antigravity") },
      gh: new GitHub(gh.run), setTimer: () => undefined, allowTimeoutMs: 200,
    });
    const t0 = Date.now();
    const r = await fast.runAllowed(1, "sleep 30");
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r.code).not.toBe(0);
  });
});

describe("rebase conflict", () => {
  it("sends the task back to its worker as changesRequested with a note", async () => {
    setWorkspace(null);
    claude.scripts.push({ effect: edit("a.txt") });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    claude.scripts.push({});
    m.onRebaseConflict({ task: 1, pr: 1, branch: "task/1-t", detail: "CONFLICT (content): a.txt" });
    expect(task().status).toEqual({ kind: "changesRequested", pr: 1 });
    await m.idle();
    expect(claude.calls.at(-1)?.text).toContain("git rebase origin/main");
    expect(log().some((e) => e.type === "message" && (e as { text: string }).text.includes("CONFLICT"))).toBe(true);
    expect(task().status.kind).toBe("prReady");
  });
});

describe("live runtimes: task.approve, task.deny, task.steer, task.interrupt", () => {
  type Step = "ask" | "hang" | "done";
  /** An in-memory runtime: each turn follows the next step; records what the manager sent. */
  class LiveRuntime implements AgentRuntime {
    readonly provider = "claude-code" as const;
    steps: Step[] = [];
    opens: SessionSpec[] = [];
    turns: string[] = [];
    steers: string[] = [];
    answers: SessionAnswer[] = [];
    interrupts = 0;
    capabilities() {
      return CLAUDE_SDK_CAPS;
    }
    async readLimits() {
      return [];
    }
    open(spec: SessionSpec, sink: RuntimeSink): RuntimeSession {
      this.opens.push(spec);
      const rt = this;
      let pending: ((a: SessionAnswer) => void) | null = null;
      let hang: ((how: "steer" | "interrupt") => void) | null = null;
      const finish = (text: string, finished = true) => {
        writeFileSync(join(spec.cwd, "a.txt"), text);
        sink({ kind: "event", event: { type: "message", role: "assistant", text } });
        sink({ kind: "turn_end", outcome: { finished, summary: text, blocked: [], failed: false } });
      };
      return {
        async startTurn(text) {
          rt.turns.push(text);
          sink({ kind: "session", id: "live-session" });
          const step = rt.steps.shift() ?? "done";
          if (step === "ask") {
            void new Promise<SessionAnswer>((r) => (pending = r)).then((a) => finish(`answer=${a.decision}`));
            sink({ kind: "request", request: { id: "r1", kind: "command", title: "npm publish", reason: "needs network", scopes: ["once", "session"] } });
          } else if (step === "hang") {
            sink({ kind: "event", event: { type: "tool_call", kind: "edit", target: "a.txt", vendor_tool: "Edit" } });
            void new Promise<"steer" | "interrupt">((r) => (hang = r)).then((how) => (how === "steer" ? finish("steered") : finish("", false)));
          } else finish("done");
        },
        async steer(text) {
          rt.steers.push(text);
          hang?.("steer");
        },
        async interrupt() {
          rt.interrupts += 1;
          hang?.("interrupt");
        },
        async respond(_id, a) {
          rt.answers.push(a);
          pending?.(a);
        },
        async close() {},
        sessionId: () => "live-session",
        alive: () => true,
      };
    }
  }

  let live: LiveRuntime;
  beforeEach(() => {
    live = new LiveRuntime();
    m = new WorkerManager({
      store: h.store, bus: h.bus, adapters: { "claude-code": new RuntimeAdapter(live, { rawDir: join(base, "raw") }), codex }, gh: new GitHub(gh.run),
      setTimer: () => undefined,
    });
    setWorkspace(null);
  });

  it("approval-required: the request waits on the task; task.approve answers the runtime and the turn goes on", async () => {
    live.steps.push("ask");
    m.enqueue({ task: 1, title: "T", ...brief, permission: "approval-required" });
    expect(task().permission).toBe("approval-required");
    await until(() => task().request !== undefined);
    expect(task().status).toEqual({ kind: "waiting", command: "npm publish" });
    expect(task().request).toMatchObject({ id: "r1", kind: "command", title: "npm publish", scopes: ["once", "session"] });
    expect(live.opens[0]?.permission).toBe("approval-required");
    await expect(cmd("task.approve", { task: 1, request: "r1", scope: "always" })).rejects.toThrow(/cannot be allowed for scope "always"/);
    await expect(cmd("task.approve", { task: 1, request: "nope" })).rejects.toThrow(/not waiting on request nope/);
    await cmd("task.approve", { task: 1, request: "r1", scope: "session" });
    await m.idle();
    expect(live.answers).toEqual([{ decision: "approve", scope: "session" }]);
    expect(log().find((e) => e.type === "approval_answer")).toMatchObject({ request: "r1", decision: "approve", scope: "session", source: "user" });
    expect(task().request).toBeUndefined();
    expect(task().status.kind).toBe("prReady");
  });

  it("task.deny sends the note to the runtime", async () => {
    live.steps.push("ask");
    m.enqueue({ task: 1, title: "T", ...brief, permission: "approval-required" });
    await until(() => task().request !== undefined);
    await cmd("task.deny", { task: 1, request: "r1", note: "Not on a Friday." });
    await m.idle();
    expect(live.answers).toEqual([{ decision: "deny", note: "Not on a Friday." }]);
    expect(log().find((e) => e.type === "approval_answer")).toMatchObject({ decision: "deny", note: "Not on a Friday." });
  });

  it("task.steer goes into the running turn; with no turn running it is a note", async () => {
    live.steps.push("hang");
    m.enqueue({ task: 1, title: "T", ...brief });
    await until(() => logTypes().includes("tool_call"));
    await cmd("task.steer", { task: 1, text: "Use pnpm." });
    await m.idle();
    expect(live.steers).toEqual(["Use pnpm."]);
    expect(log().find((e) => e.type === "message" && (e as { steer?: boolean }).steer)).toMatchObject({ role: "user", text: "Use pnpm." });
    await cmd("task.steer", { task: 1, text: "Also a README." });
    await m.idle();
    expect(live.turns.at(-1)).toBe("Also a README.");
    expect(live.opens).toHaveLength(1);
  });

  it("task.interrupt stops the turn; the session stays and a note continues it", async () => {
    live.steps.push("hang");
    h.store.upsert("settings", SETTINGS_ID, { worker_efforts: { "claude-code": "high" } });
    m.enqueue({ task: 1, title: "T", ...brief });
    await until(() => logTypes().includes("tool_call"));
    await cmd("task.interrupt", { task: 1 });
    await m.idle();
    expect(live.interrupts).toBe(1);
    expect(task().status.kind).toBe("stopped");
    expect(logTypes()).toContain("interrupted");
    await cmd("task.note", { task: 1, text: "Carry on." });
    await m.idle();
    expect(live.turns.at(-1)).toBe("Carry on.");
    expect(live.opens).toHaveLength(1);
    expect(live.opens[0]?.effort).toBe("high");
    expect(task().status.kind).toBe("prReady");
  });

  it("a runtime without the feature refuses the command", async () => {
    codex.scripts.push({ effect: edit("a.txt"), gate: new Promise(() => undefined) });
    m.enqueue({ task: 1, title: "T", ...brief, provider: "codex" });
    await until(() => task().status.kind === "running");
    await expect(cmd("task.interrupt", { task: 1 })).rejects.toThrow(/cannot interrupt/);
    await m.stopTask(1);
  });
});
