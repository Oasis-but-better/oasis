// The task state machine, with scripted adapters, real temp git repos and the fake `gh`.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
import { WorkerManager } from "./manager.ts";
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
  scripts: Script[] = [];
  private cwd = "";
  private run?: { channel: Channel<WorkerEvent>; done: Promise<RunOutcome> };
  private stopped = false;
  private abort: () => void = () => undefined;

  constructor(readonly provider: WorkerProvider) {}

  async start(spec: WorkerStartSpec) {
    this.cwd = spec.cwd;
    this.begin("start", spec.brief);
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
afterEach(() => h.close());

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

    expect(logTypes()).toEqual(["message", "phase", "tool_call", "phase", "message", "phase", "check", "phase", "pr_opened"]);
    expect(log().find((e) => e.type === "check")).toMatchObject({ command: "test -f a.txt", ok: true });
    const pr = h.store.get<PullRequest>("prs", "1") as PullRequest;
    expect(pr).toMatchObject({ task: 1, number: 100, state: "open", oasis_check: "Passed: test -f a.txt", branch: "task/1-add-a-file" });
    expect(pr.files.map((f) => f.path)).toEqual(["src/a.ts"]); // the fake gh's diff
    expect(h.states.some((s) => s.entity === "pr")).toBe(true);
    expect(h.store.readEvents("agent:pebble").map((e) => e.type)).toEqual(["worker_report"]);
    expect(gh.calls.some((c) => c.startsWith("pr create"))).toBe(true);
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

  it("a rate-limit failure sends the task back to the queue with its branch kept", async () => {
    setWorkspace(null);
    claude.scripts.push({
      events: [{ type: "provider_error", provider: "claude-code", code: "rate_limit", resets_at: "2999-01-01T00:00:00.000Z", branch_saved: true }],
      outcome: { finished: false, failed: true, failure: "rate_limit" },
    });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    // Back in line (no plan limit reads as full here), then the vendor session is resumed.
    expect(kinds()).toEqual(["queued", "running", "queued", "running", "prReady"]);
    expect(claude.calls.map((c) => c.kind)).toEqual(["start", "send"]);
    expect(existsSync(join(folder, ".worktrees", "task-1"))).toBe(true);
  });

  it("an expired login makes the task stuck and wakes the lead", async () => {
    claude.scripts.push({ outcome: { finished: false, failed: true, failure: "auth" } });
    m.enqueue({ task: 1, title: "T", ...brief });
    await m.idle();
    expect(task().status).toEqual({ kind: "stuck", reason: "Claude Code needs you to sign in again" });
    expect(h.store.readEvents("agent:pebble").map((e) => e.type)).toEqual(["worker_report"]);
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
    expect(claude.calls[0]?.text).toContain("- a.txt exists");
    expect(task().status.kind).toBe("prReady");
    expect((await by["oasis.start_worker"]?.run(startArgs, ctx))?.preview).toMatch(/already exists/);
    expect((await by["oasis.start_worker"]?.run({ ...startArgs, task: 2, repo: "x/none" }, ctx))?.ok).toBe(false);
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
