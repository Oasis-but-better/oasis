import { afterEach, describe, expect, it } from "vitest";

import type { PullRequest, Task, Workspace } from "../contract/index.ts";
import { createBus, type BusTopics } from "../core/index.ts";
import { createPrHandlers, GitHub } from "../github/index.ts";
import { WorkspaceManager, createWorkspaceHandlers } from "../workspace/index.ts";
import { createLeadTools } from "./index.ts";
import { createOasisTools } from "./oasis.ts";
import { kit, type Kit } from "./testkit.ts";
import type { ServiceResult, WorkerService } from "./workerService.ts";

let k: Kit;
afterEach(() => k?.close());

/** Fake stream E: records every call, answers from a script. */
function fakeWorkers(over: Partial<Record<keyof WorkerService, ServiceResult>> = {}) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const answer = (fn: keyof WorkerService): ServiceResult => over[fn] ?? { ok: true, text: `${fn} done` };
  const svc = Object.fromEntries(
    (["start", "message", "stop", "handoff", "runCheck", "listTasks", "readTask", "readEvidence"] as const).map((fn) => [
      fn, async (...args: unknown[]) => (calls.push({ fn, args }), answer(fn)),
    ]),
  ) as unknown as WorkerService;
  return { svc, calls };
}

function tools(workers: WorkerService, handlers: Parameters<typeof createOasisTools>[0]["handlers"] = []) {
  const list = createOasisTools({ workers, handlers, bus: createBus() });
  const by = Object.fromEntries(list.map((t) => [t.name, t]));
  return { list, by };
}

describe("registry", () => {
  it("has every oasis tool from the contract with the right effect", () => {
    k = kit();
    const { list } = tools(fakeWorkers().svc);
    const effect = (n: string) => list.find((t) => t.name === n)?.effect;
    for (const n of ["oasis.ask_user", "oasis.propose_plan", "oasis.request_approval", "oasis.propose_memory", "oasis.env_propose", "oasis.env_request"]) expect(effect(n), n).toBe("needsUser");
    for (const n of ["oasis.start_worker", "oasis.message_worker", "oasis.stop_worker", "oasis.handoff", "oasis.run_check", "oasis.merge_pr", "oasis.set_check", "oasis.record_decision"]) {
      expect(effect(n), n).toBe("changesState");
    }
    for (const n of ["oasis.list_tasks", "oasis.read_task", "oasis.read_evidence", "oasis.list_prs", "oasis.read_decision", "oasis.search_history", "oasis.env_status"]) expect(effect(n), n).toBe("readOnly");
    expect(list).toHaveLength(21);
  });

  it("createLeadTools has unique names and every schema is an object schema", () => {
    k = kit();
    const lt = createLeadTools({ workers: fakeWorkers().svc, handlers: [], bus: createBus(), browser: { open: async () => { throw new Error("no"); } } });
    const names = lt.tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of ["Read", "Glob", "Grep", "Bash", "web_search", "web_fetch", "browser_navigate", "browser_snapshot", "browser_click", "browser_type", "browser_screenshot", "oasis.merge_pr"]) {
      expect(names).toContain(n);
    }
    for (const t of lt.tools) expect((t.schema as { type: string }).type, t.name).toBe("object");
    // Read-only tools are the ones the loop may replay safely.
    expect(lt.tools.find((t) => t.name === "browser_click")?.effect).toBe("readOnly");
  });

  it("leaves browser tools out without a launcher", () => {
    k = kit();
    const lt = createLeadTools({ workers: fakeWorkers().svc, handlers: [], bus: createBus() });
    expect(lt.tools.some((t) => t.name.startsWith("browser_"))).toBe(false);
  });
});

describe("pausing tools", () => {
  it("return ok for valid input (the loop then writes turn_paused with the input id)", async () => {
    k = kit(["app", "lib"]);
    const { by } = tools(fakeWorkers().svc);
    const ctx = k.ctx();
    const q = (question: string) => ({ question, options: ["a", "b"] });
    expect((await by["oasis.ask_user"]?.run({ id: "ask-1", questions: [q("one")] }, ctx))?.ok).toBe(true);
    expect((await by["oasis.ask_user"]?.run({ id: "ask-1", questions: [q("1"), q("2"), q("3")] }, ctx))?.ok).toBe(true);
    expect((await by["oasis.ask_user"]?.run({ id: "ask-1", question: "legacy", options: ["x"] }, ctx))?.ok).toBe(true);
    const plan = { id: "plan-1", tasks: [{ title: "T", repo: "me/app", criteria: ["works"], check: "npm test" }] };
    expect((await by["oasis.propose_plan"]?.run(plan, ctx))?.ok).toBe(true);
    expect((await by["oasis.request_approval"]?.run({ id: "ap-1", task: 3, command: "npm i left-pad", reason: "needs it", tries: 2 }, ctx))?.ok).toBe(true);
    expect((await by["oasis.propose_memory"]?.run({ id: "mem-1", note: "Use pnpm", reason: "repo uses pnpm" }, ctx))?.ok).toBe(true);
  });

  it("refuse bad input without pausing", async () => {
    k = kit();
    const { by } = tools(fakeWorkers().svc);
    const ctx = k.ctx();
    const q = { question: "q", options: [] };
    const bad: [string, unknown][] = [
      ["oasis.ask_user", { id: "a", questions: [] }],
      ["oasis.ask_user", { id: "a", questions: [q, q, q, q] }],
      ["oasis.ask_user", { id: "a", questions: [{ question: "", options: [] }] }],
      ["oasis.ask_user", { questions: [q] }],
      ["oasis.ask_user", "nope"],
      ["oasis.propose_plan", { id: "p", tasks: [] }],
      ["oasis.propose_plan", { id: "p", tasks: [{ title: "T", repo: "other/repo", criteria: ["x"] }] }],
      ["oasis.propose_plan", { id: "p", tasks: [{ title: "T", repo: "me/app", criteria: [] }] }],
      ["oasis.request_approval", { id: "a", task: "3", command: "x" }],
      ["oasis.request_approval", { id: "a", task: 3, command: " " }],
      ["oasis.propose_memory", { id: "m", note: "n", reason: "two\nlines" }],
      ["oasis.propose_memory", { id: "m", note: "", reason: "r" }],
    ];
    for (const [name, input] of bad) expect((await by[name]?.run(input, ctx))?.ok, `${name} ${JSON.stringify(input)}`).toBe(false);
  });
});

describe("worker tools call WorkerService", () => {
  it("passes workspace and validated args through, and relays the result", async () => {
    k = kit();
    const w = fakeWorkers({ readTask: { ok: true, text: "task 3: running\nlast: wrote tests" }, runCheck: { ok: false, text: "check failed: 2 tests" } });
    const { by } = tools(w.svc);
    const ctx = k.ctx();
    expect((await by["oasis.start_worker"]?.run({ task: 1, title: "T", repo: "me/app", branch: "oasis/t1", provider: "codex" }, ctx))?.ok).toBe(true);
    await by["oasis.message_worker"]?.run({ task: 1, brief_add: "also docs", criteria_add: ["docs updated"] }, ctx);
    await by["oasis.stop_worker"]?.run({ task: 1 }, ctx);
    await by["oasis.handoff"]?.run({ task: 1, to: "claude-code", note: "stuck on types" }, ctx);
    const rc = await by["oasis.run_check"]?.run({ task: 1 }, ctx);
    const rt = await by["oasis.read_task"]?.run({ task: 3 }, ctx);
    await by["oasis.list_tasks"]?.run({}, ctx);
    await by["oasis.read_evidence"]?.run({ pr: 7 }, ctx);
    expect(w.calls).toEqual([
      { fn: "start", args: ["ws1", { task: 1, title: "T", repo: "me/app", branch: "oasis/t1", provider: "codex" }] },
      { fn: "message", args: ["ws1", { task: 1, brief_add: "also docs", criteria_add: ["docs updated"] }] },
      { fn: "stop", args: ["ws1", 1] },
      { fn: "handoff", args: ["ws1", { task: 1, to: "claude-code", note: "stuck on types" }] },
      { fn: "runCheck", args: ["ws1", 1] },
      { fn: "readTask", args: ["ws1", 3] },
      { fn: "listTasks", args: ["ws1"] },
      { fn: "readEvidence", args: ["ws1", 7] },
    ]);
    expect(rc).toMatchObject({ ok: false, preview: "check failed: 2 tests" });
    expect(rt).toMatchObject({ ok: true, preview: "task 3: running", output: "task 3: running\nlast: wrote tests" });
  });

  it("validates before calling the service", async () => {
    k = kit();
    const w = fakeWorkers();
    const { by } = tools(w.svc);
    const ctx = k.ctx();
    const bad: [string, unknown][] = [
      ["oasis.start_worker", { task: 1, title: "T", repo: "me/nope", branch: "b", provider: "codex" }],
      ["oasis.start_worker", { task: 1, title: "T", repo: "me/app", branch: "--upload-pack=x", provider: "codex" }],
      ["oasis.start_worker", { task: 1, title: "T", repo: "me/app", branch: "a/../b", provider: "codex" }],
      ["oasis.start_worker", { task: 1, title: "T", repo: "me/app", branch: "b", provider: "gpt" }],
      ["oasis.start_worker", { task: 1.5, title: "T", repo: "me/app", branch: "b", provider: "codex" }],
      ["oasis.start_worker", { task: 1, title: "T", repo: "me/app", branch: "b", provider: "codex", model: "--help" }],
      ["oasis.message_worker", { task: 1 }],
      ["oasis.handoff", { task: 1, to: "nobody" }],
      ["oasis.stop_worker", {}],
      ["oasis.read_evidence", { pr: "x" }],
    ];
    for (const [name, input] of bad) expect((await by[name]?.run(input, ctx))?.ok, `${name} ${JSON.stringify(input)}`).toBe(false);
    expect(w.calls).toHaveLength(0);
  });

  it("passes an optional worker model to the service", async () => {
    k = kit();
    const w = fakeWorkers();
    const { by } = tools(w.svc);
    const r = await by["oasis.start_worker"]?.run({ task: 1, title: "T", repo: "me/app", branch: "b", provider: "claude-code", model: "opus" }, k.ctx());
    expect(r?.ok).toBe(true);
    expect(w.calls[0]).toEqual({ fn: "start", args: ["ws1", { task: 1, title: "T", repo: "me/app", branch: "b", provider: "claude-code", model: "opus" }] });
  });

  it("turns a throwing service into a failed result", async () => {
    k = kit();
    const { by } = tools({ ...fakeWorkers().svc, stop: async () => { throw new Error("worker gone"); } });
    const r = await by["oasis.stop_worker"]?.run({ task: 1 }, k.ctx());
    expect(r).toMatchObject({ ok: false, preview: "worker gone" });
  });
});

describe("F integration", () => {
  function seedPr(state: PullRequest["state"] = "open") {
    const task: Task = { id: 5, workspace: "ws1", repo: "me/app", title: "T", branch: "oasis/t5", check_command: "npm test", status: { kind: "prReady", pr: 9 }, turn: 1, criteria: [], provider: "codex" };
    const pr: PullRequest = { id: 9, number: 41, workspace: "ws1", task: 5, repo: "me/app", title: "Add thing", branch: "oasis/t5", summary: "s", oasis_check: "passed", files: [], state, touches_ui: false };
    k.store.upsert("tasks", "5", task, "ws1");
    k.store.upsert("prs", "9", pr, "ws1");
  }

  function real() {
    const calls: string[][] = [];
    const gh = new GitHub(async (args) => (calls.push(args), { stdout: "", stderr: "" }));
    const manager = new WorkspaceManager(gh, k.dir);
    const handlers = [...createPrHandlers({ gh }), ...createWorkspaceHandlers({ manager })];
    return { calls, ...tools(fakeWorkers().svc, handlers) };
  }

  it("merge_pr is off unless the user turned on lead merging", async () => {
    k = kit();
    seedPr();
    const { by, calls } = real();
    const r = await by["oasis.merge_pr"]?.run({ pr: 9 }, k.ctx("c-off"));
    expect(r?.ok).toBe(false);
    expect(r?.preview).toMatch(/Merging is off/);
    expect(calls.some((c) => c[1] === "merge")).toBe(false);
  });

  it("merge_pr runs F's pr.merge handler: gh called, PR and task marked merged", async () => {
    k = kit();
    seedPr();
    k.store.upsert("settings", "global", { lead_can_merge: true });
    const { by, calls } = real();
    const r = await by["oasis.merge_pr"]?.run({ pr: 9, method: "squash" }, k.ctx("c-merge"));
    expect(r?.ok).toBe(true);
    expect(calls).toContainEqual(["pr", "merge", "41", "--repo", "me/app", "--squash"]);
    expect(k.store.get<PullRequest>("prs", "9")?.state).toBe("merged");
    expect(k.store.get<Task>("tasks", "5")?.status).toEqual({ kind: "merged", pr: 9 });
    const log = k.store.readEvents("agent:ws1");
    expect(log.some((e) => e.type === "user_action" && (e as { action?: string }).action === "merge_pr")).toBe(true);
  });

  it("merge_pr refuses a closed PR, an unknown PR, a bad method, and another workspace's PR", async () => {
    k = kit();
    seedPr("closed");
    const { by, calls } = real();
    expect((await by["oasis.merge_pr"]?.run({ pr: 9 }, k.ctx()))?.preview).toMatch(/closed, not open/);
    expect((await by["oasis.merge_pr"]?.run({ pr: 99 }, k.ctx()))?.preview).toMatch(/unknown pr/);
    seedPr("open");
    k.store.upsert("settings", "global", { lead_can_merge: true });
    expect((await by["oasis.merge_pr"]?.run({ pr: 9, method: "yolo" }, k.ctx()))?.ok).toBe(false);
    const other = { ...(k.store.get<PullRequest>("prs", "9") as PullRequest), workspace: "ws2" };
    k.store.upsert("prs", "9", other, "ws2");
    expect((await by["oasis.merge_pr"]?.run({ pr: 9 }, k.ctx()))?.preview).toMatch(/unknown pr/);
    expect(calls.some((c) => c[1] === "merge")).toBe(false);
  });

  it("merge_pr applies once for a replayed call id", async () => {
    k = kit();
    seedPr();
    k.store.upsert("settings", "global", { lead_can_merge: true });
    const { by, calls } = real();
    await by["oasis.merge_pr"]?.run({ pr: 9, method: "merge" }, k.ctx("c-same"));
    const again = await by["oasis.merge_pr"]?.run({ pr: 9, method: "merge" }, k.ctx("c-same"));
    // The second call sees a merged PR and is refused before any side effect.
    expect(again?.ok).toBe(false);
    expect(calls.filter((c) => c[1] === "merge")).toHaveLength(1);
  });

  it("list_prs reads the store", async () => {
    k = kit();
    seedPr();
    const { by } = real();
    const r = await by["oasis.list_prs"]?.run({}, k.ctx());
    expect(r?.output).toContain("#9 [open] task 5 me/app oasis/t5: Add thing");
    k.store.remove("prs", "9");
    expect((await by["oasis.list_prs"]?.run({}, k.ctx()))?.output).toBe("No PRs");
  });

  it("set_check reports, then sets through workspace.update", async () => {
    k = kit();
    const { by } = real();
    const before = await by["oasis.set_check"]?.run({ repo: "me/app" }, k.ctx());
    expect(before?.output).toMatch(/Not set/);
    const r = await by["oasis.set_check"]?.run({ repo: "me/app", command: "npm test" }, k.ctx("c-set"));
    expect(r?.ok).toBe(true);
    expect(k.store.get<Workspace>("workspaces", "ws1")?.repos[0]?.check).toBe("npm test");
    expect((await by["oasis.set_check"]?.run({ repo: "me/nope", command: "x" }, k.ctx()))?.ok).toBe(false);
    expect((await by["oasis.set_check"]?.run({ repo: "me/app", command: "a\nb" }, k.ctx()))?.ok).toBe(false);
  });

  it("fails clearly when the handler is not registered", async () => {
    k = kit();
    seedPr();
    k.store.upsert("settings", "global", { lead_can_merge: true });
    const { by } = tools(fakeWorkers().svc, []);
    const r = await by["oasis.merge_pr"]?.run({ pr: 9 }, k.ctx());
    expect(r).toMatchObject({ ok: false, preview: "no handler for pr.merge" });
  });
});

describe("decision log tools", () => {
  const S = "agent:ws1";
  it("record_decision appends a linked `decision` event; the same title is not recorded twice; read_decision shows it in full", async () => {
    k = kit();
    const events: string[] = [];
    const bus = createBus<BusTopics>();
    bus.on("event", (e) => events.push(e.type));
    const by = Object.fromEntries(createOasisTools({ workers: fakeWorkers().svc, handlers: [], bus }).map((t) => [t.name, t]));
    const first = k.store.appendEvent(S, { type: "user_message", source: "ios", text: "use sqlite, not postgres" });
    const r = await by["oasis.record_decision"]!.run({ title: "Use SQLite", decision: "SQLite for storage", why: "one file", rejected: ["Postgres"] }, k.ctx());
    expect(r).toMatchObject({ ok: true });
    const d = k.store.readEvents(S).find((e) => e.type === "decision");
    expect(d).toMatchObject({ id: "d1", workspace: "ws1", title: "Use SQLite", rejected: ["Postgres"], source_seq: [first.seq] });
    expect(events).toEqual(["decision"]);
    expect(await by["oasis.record_decision"]!.run({ title: "use sqlite", decision: "x", why: "y" }, k.ctx("call-2"))).toMatchObject({ ok: true, preview: "Already recorded d1" });
    expect(k.store.readEvents(S).filter((e) => e.type === "decision")).toHaveLength(1);
    const bad = await by["oasis.record_decision"]!.run({ title: "T", decision: "D", why: "W", source_seq: [9999] }, k.ctx("call-3"));
    expect(bad.ok).toBe(false);
    const read = await by["oasis.read_decision"]!.run({ id: "d1" }, k.ctx());
    expect(read.output).toContain("Rejected: Postgres");
    expect((await by["oasis.read_decision"]!.run({ id: "d9" }, k.ctx())).ok).toBe(false);
  });

  it("search_history reads the whole log, read-only", async () => {
    k = kit();
    const by = Object.fromEntries(createOasisTools({ workers: fakeWorkers().svc, handlers: [], bus: createBus() }).map((t) => [t.name, t]));
    k.store.appendEvent(S, { type: "user_message", source: "ios", text: "remember the staging password is rotated monthly" });
    const hit = await by["oasis.search_history"]!.run({ query: "staging rotated" }, k.ctx());
    expect(hit.ok).toBe(true);
    expect(hit.output).toMatch(/\[seq \d+ · .* · user_message\].*staging password/);
    expect((await by["oasis.search_history"]!.run({ query: "nothing here" }, k.ctx())).preview).toBe("No matches");
    expect((await by["oasis.search_history"]!.run({ query: "" }, k.ctx())).ok).toBe(false);
  });
});
