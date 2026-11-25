import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, type Context, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentLogEvent } from "../contract/index.ts";
import { createBus } from "../core/bus.ts";
import { fixedClock } from "../core/clock.ts";
import type { LeadTool } from "../core/index.ts";
import { Store } from "../store/index.ts";
import { createFakeProvider } from "../testing/index.ts";
import { API_LIMIT_WAIT_MS, LeadAgent, type LeadDeps } from "./lead.ts";
import { PUSHBACK_RULES } from "./prompt.ts";
import { INTERRUPTED_TEXT, WAITING_TEXT } from "./request.ts";

const WS = "w1";
const S = `agent:${WS}`;
let dir: string;
let store: Store;
let clock: ReturnType<typeof fixedClock>;
let fake: FauxProviderHandle;
let seen: Context[];

const echo: LeadTool = {
  name: "oasis.echo", description: "echo", schema: { type: "object", properties: { v: { type: "string" } } }, effect: "readOnly",
  run: async (i) => ({ ok: true, preview: `echo ${(i as { v?: string }).v}` }),
};
const big: LeadTool = {
  name: "oasis.big", description: "big", schema: { type: "object", properties: {} }, effect: "readOnly",
  run: async () => ({ ok: true, preview: "big output", output: "x".repeat(2000) }),
};
const ask: LeadTool = {
  name: "oasis.ask_user", description: "ask", schema: { type: "object", properties: { id: { type: "string" } } }, effect: "needsUser",
  run: async () => ({ ok: true, preview: "asked" }),
};

function setup(over: Partial<LeadDeps> = {}) {
  fake = createFakeProvider([]);
  const model = fake.getModel();
  const agent = new LeadAgent({
    store, clock, model, tools: [echo, big, ask],
    streamFn: (m, c, o) => {
      seen.push(c as unknown as Context);
      return fake.provider.streamSimple(m, c, o);
    },
    retry: { sleep: async () => undefined },
    setTimer: () => undefined,
    ...over,
  });
  agents.push(agent);
  return agent;
}
const say = (text: string) => store.appendEvent(S, { type: "user_message", source: "ios", text });
const log = () => store.readEvents(S) as AgentLogEvent[];
const types = () => log().map((e) => e.type);
const ctx = () =>
  store.appendEvent(S, { type: "context", tasks: [], prs: [], plan: null, plan_limits: [], pending: { asks: [], approvals: [], memory: [] } });
const agents: LeadAgent[] = [];
const reply = (...b: Parameters<typeof fauxAssistantMessage>[0] extends infer T ? (T extends unknown[] ? T : [T]) : never) => fauxAssistantMessage(b as never);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-lead-"));
  clock = fixedClock();
  store = new Store({ dataDir: dir, clock });
  seen = [];
});
afterEach(async () => {
  for (const a of agents.splice(0)) await a.whenIdle(WS);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("lead turn", () => {
  it("runs one full turn: context, reply, usage, turn_ended", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxText("Hello."))]);
    say("hi");
    await agent.notify(WS);
    expect(types()).toEqual(["user_message", "turn_started", "context", "assistant_text", "turn_ended"]);
    const started = log()[1]!;
    expect(started).toMatchObject({ type: "turn_started", runtime: "oasis", billing: "api" });
    expect(store.listUsage()).toHaveLength(1);
    const ended = log()[4]!;
    expect(ended.type === "turn_ended" && ended.tokens_in > 0).toBe(true);
  });

  it("runs a tool call and sends its result back", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxToolCall("oasis_echo", { v: "a" }, { id: "c1" })), reply(fauxText("done"))]);
    say("go");
    await agent.notify(WS);
    expect(types()).toEqual(["user_message", "turn_started", "context", "tool_call", "tool_result", "context", "assistant_text", "turn_ended"]);
    const call = log().find((e) => e.type === "tool_call");
    expect(call).toMatchObject({ call: "c1", tool: "oasis.echo", input: { v: "a" } });
    expect(log().find((e) => e.type === "tool_result")).toMatchObject({ call: "c1", ok: true, preview: "echo a" });
    const second = seen[1]!.messages;
    expect(second.some((m) => m.role === "toolResult" && m.toolCallId === "c1")).toBe(true);
  });

  it("spills big tool output to a blob and sends the full text", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxToolCall("oasis_big", {}, { id: "c1" })), reply(fauxText("ok"))]);
    say("go");
    await agent.notify(WS);
    const r = log().find((e) => e.type === "tool_result");
    expect(r?.type === "tool_result" && r.spill).toBeTruthy();
    const tr = seen[1]!.messages.find((m) => m.role === "toolResult");
    expect(tr && tr.role === "toolResult" && tr.content[0]).toMatchObject({ text: "x".repeat(2000) });
  });

  it("rebuilds the request from the log only (thinking replay round trip)", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxThinking("plan it"), fauxToolCall("oasis_echo", { v: "z" }, { id: "c1" })), reply(fauxText("fin"))]);
    say("think");
    await agent.notify(WS);
    expect(log().filter((e) => e.type === "thinking")).toHaveLength(1);
    const asst = seen[1]!.messages.find((m) => m.role === "assistant");
    expect(asst && asst.role === "assistant" && asst.content.map((c) => c.type)).toEqual(["thinking", "toolCall"]);
    // Every request ends with the live-state context message.
    const last = seen[1]!.messages.at(-1)!;
    expect(last.role === "user" && String(last.content)).toContain("[Live state. Not from the user.]");
  });

  it("steer: a message typed mid-turn reaches the next request", async () => {
    const agent = setup();
    const slow: LeadTool = { ...echo, name: "oasis.slow", run: async () => { say("also do B"); return { ok: true, preview: "s" }; } };
    const a2 = setup({ tools: [slow] });
    fake.setResponses([reply(fauxToolCall("oasis_slow", {}, { id: "c1" })), reply(fauxText("ok both"))]);
    void agent;
    say("do A");
    await a2.notify(WS);
    const msgs = seen[1]!.messages.filter((m) => m.role === "user").map((m) => String(m.content));
    expect(msgs).toContain("do A");
    expect(msgs).toContain("also do B");
    expect(types().filter((t) => t === "turn_started")).toHaveLength(1);
  });

  it("follow-up: a message after the turn ended starts a new turn", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxText("one")), reply(fauxText("two"))]);
    say("a");
    await agent.notify(WS);
    say("b");
    await agent.notify(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
  });

  it("limit: stops tool calls at the per-turn cap and says so", async () => {
    const agent = setup({ maxToolCalls: 1 });
    fake.setResponses([reply(fauxToolCall("oasis_echo", { v: "1" }, { id: "c1" })), reply(fauxText("summary"))]);
    say("go");
    await agent.notify(WS);
    const last = seen.at(-1)!.messages.at(-1)!;
    expect(last.role === "user" && String(last.content)).toContain("Turn limit reached");
    expect(types().at(-1)).toBe("turn_ended");
  });
});

describe("pausing tools", () => {
  it("pauses on ask_user, then resumes with the answer", async () => {
    const agent = setup();
    store.upsert("workspaces", WS, { id: WS, name: WS }, WS);
    fake.setResponses([reply(fauxToolCall("oasis_ask_user", { id: "ask1", q: "which?" }, { id: "c1" })), reply(fauxText("thanks"))]);
    say("start");
    await agent.notify(WS);
    expect(types().slice(-3)).toEqual(["tool_call", "turn_paused", "turn_ended"]);
    expect(store.get<{ pending_ask?: string | null }>("workspaces", WS)?.pending_ask).toBe("ask1");
    expect(log().some((e) => e.type === "tool_result")).toBe(false);
    expect(log().find((e) => e.type === "turn_paused")).toMatchObject({ waiting_for: "ask1" });
    store.appendEvent(S, { type: "user_answer", ask: "ask1", source: "ios", text: "blue" } as never);
    expect(await agent.resume(WS, "ask1", { text: "blue" })).toBe(true);
    expect(store.get<{ pending_ask?: string | null }>("workspaces", WS)?.pending_ask).toBeNull();
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
    const tr = seen.at(-1)!.messages.find((m) => m.role === "toolResult");
    expect(tr && tr.role === "toolResult" && tr.content[0]).toMatchObject({ text: "blue" });
    expect(await agent.resume(WS, "ask1", { text: "again" })).toBe(false);
  });

  it("a typed message while paused closes the ask and starts a turn", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxToolCall("oasis_ask_user", { id: "ask1" }, { id: "c1" })), reply(fauxText("ok"))]);
    say("start");
    await agent.notify(WS);
    say("never mind");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "tool_result")).toMatchObject({ call: "c1", ok: false });
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
  });

  it("an unanswered ask shows the model the waiting text", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxToolCall("oasis_ask_user", { id: "ask1" }, { id: "c1" }))]);
    say("start");
    await agent.notify(WS);
    const { buildRequest } = await import("./request.ts");
    const built = buildRequest(log(), {
      system: "s", tools: [], model: { api: "x" as never, provider: "p", id: "m" }, wire: (n) => n,
      getBlob: (id) => store.getBlob(id), limits: agent.limits,
    });
    const tr = built.messages.find((m) => m.role === "toolResult");
    expect(tr && tr.role === "toolResult" && tr.content[0]).toMatchObject({ text: WAITING_TEXT });
  });
});

describe("crash recovery", () => {
  it("closes a cut-off turn: interrupted result, then turn_ended", async () => {
    const agent = setup();
    say("go");
    ctx();
    store.appendEvent(S, { type: "turn_started", runtime: "oasis", model: "m", billing: "api", context_tokens: 1 });
    store.appendEvent(S, { type: "tool_call", call: "c1", tool: "oasis.echo", input: {} });
    expect(await agent.recover()).toEqual([S]);
    expect(types().slice(-2)).toEqual(["tool_result", "turn_ended"]);
    expect(log().at(-2)).toMatchObject({ call: "c1", ok: false, preview: INTERRUPTED_TEXT });
    expect(log().at(-1)).toMatchObject({ interrupted: true });
  });

  it("keeps a paused turn paused", async () => {
    const agent = setup();
    say("go");
    ctx();
    store.appendEvent(S, { type: "turn_started", runtime: "oasis", model: "m", billing: "api", context_tokens: 1 });
    store.appendEvent(S, { type: "tool_call", call: "c1", tool: "oasis.ask_user", input: { id: "a1" } });
    store.appendEvent(S, { type: "turn_paused", waiting_for: "a1" });
    await agent.recover({ resume: true });
    expect(log().some((e) => e.type === "tool_result")).toBe(false);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(1);
    expect(log().at(-1)).not.toMatchObject({ interrupted: true });
  });

  it("closes an approval card whose task no longer waits, so a worker report wakes the lead", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxText("reviewed"))]);
    store.upsert("tasks", "1", { id: 1, workspace: WS, status: { kind: "prReady", pr: 1 } }, WS);
    say("go");
    ctx();
    store.appendEvent(S, { type: "turn_started", runtime: "oasis", model: "m", billing: "api", context_tokens: 1 });
    store.appendEvent(S, { type: "tool_call", call: "c1", tool: "oasis.request_approval", input: { id: "card", task: 1, command: "x" } });
    store.appendEvent(S, { type: "turn_paused", waiting_for: "card" });
    store.appendEvent(S, { type: "turn_ended", tokens_in: 0, tokens_out: 0 });
    store.appendEvent(S, { type: "worker_report", tasks: [1] });
    await agent.recover({ resume: true });
    await agent.whenIdle(WS);
    expect(log().find((e) => e.type === "tool_result" && e.call === "c1")).toMatchObject({ ok: true });
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
  });

  it("with resume, restarts a turn that was cut off", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxText("back"))]);
    say("go");
    ctx();
    store.appendEvent(S, { type: "turn_started", runtime: "oasis", model: "m", billing: "api", context_tokens: 1 });
    await agent.recover({ resume: true });
    await agent.whenIdle(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
    expect(types().at(-1)).toBe("turn_ended");
    expect(log().some((e) => e.type === "assistant_text")).toBe(true);
  });
});

describe("compaction", () => {
  const fill = (n: number) => {
    for (let i = 0; i < n; i++) {
      say(`message ${i} ${"w".repeat(400)}`);
      store.appendEvent(S, { type: "assistant_text", text: `reply ${i} ${"w".repeat(400)}` });
    }
  };

  it("manual: summarizes, emits compacted, and later requests start from the summary", async () => {
    const agent = setup();
    fill(5);
    fake.setResponses([reply(fauxText("SUMMARY TEXT")), reply(fauxText("after"))]);
    const e = await agent.compact(WS);
    expect(e).toMatchObject({ type: "compacted", reason: "manual", summary: "SUMMARY TEXT" });
    expect(e!.tokens_after).toBeLessThan(e!.tokens_before);
    expect(store.listUsage().some((u) => (u.value as { kind: string }).kind === "compaction")).toBe(true);
    say("next");
    await agent.notify(WS);
    const msgs = seen.at(-1)!.messages.map((m) => (m.role === "user" ? String(m.content) : ""));
    expect(msgs.some((t) => t.includes("SUMMARY TEXT"))).toBe(true);
    expect(msgs.some((t) => t.startsWith("message 0"))).toBe(false);
  });

  it("manual with nothing to compact is a no-op", async () => {
    const agent = setup();
    say("only");
    expect(await agent.compact(WS)).toBeUndefined();
  });

  it("size: compacts at 80% of the context limit before the request", async () => {
    const agent = setup({ contextLimit: () => 1000 });
    fill(5);
    say("now");
    fake.setResponses([reply(fauxText("SIZE SUMMARY")), reply(fauxText("ok"))]);
    await agent.notify(WS);
    expect(log().find((e) => e.type === "compacted")).toMatchObject({ reason: "size" });
    const i = types().indexOf("compacted");
    expect(i).toBeLessThan(types().indexOf("turn_started"));
  });

  it("idle: compacts after 1 h, skips below the 60K context floor", async () => {
    const agent = setup({ minIdleTokens: 100 });
    fill(5);
    expect(await agent.idleSweep()).toBe(0);
    clock.advance(61 * 60 * 1000);
    fake.setResponses([reply(fauxText("IDLE SUMMARY"))]);
    expect(await agent.idleSweep()).toBe(1);
    expect(log().find((e) => e.type === "compacted")).toMatchObject({ reason: "idle", idle_minutes: 61 });
    expect(await agent.idleSweep()).toBe(0);

    const small = setup();
    store.appendEvent("agent:w2", { type: "user_message", source: "ios", text: "tiny" });
    clock.advance(2 * 60 * 60 * 1000);
    expect(await small.idleSweep()).toBe(0);
  });

  it("idle: compact_idle_min_tokens sets the context floor; mode never and on_return skip the sweep", async () => {
    const cfg = (extra: Record<string, unknown>) => () => ({ pruneRatio: 0.5, summaryRatio: 0.8, keepTurns: 4, keepTokens: 12_000, ...extra });
    fill(5);
    clock.advance(61 * 60 * 1000);
    expect(await setup({ compact: cfg({ idleMinTokens: 10_000_000 }) }).idleSweep()).toBe(0);
    expect(await setup({ compact: cfg({ idleMinTokens: 100, idleMode: "never" }) }).idleSweep()).toBe(0);
    expect(await setup({ compact: cfg({ idleMinTokens: 100, idleMode: "on_return" }) }).idleSweep()).toBe(0);
    expect(log().some((e) => e.type === "compacted")).toBe(false);
  });

  it("idle on_return: the next message compacts first, then its request runs on the summary", async () => {
    const agent = setup({ compact: () => ({ pruneRatio: 0.5, summaryRatio: 0.8, keepTurns: 2, keepTokens: 12_000, idleMinTokens: 100, idleMode: "on_return" }) });
    fill(5);
    ctx();
    clock.advance(61 * 60 * 1000);
    fake.setResponses([reply(fauxText("RETURN SUMMARY")), reply(fauxText("welcome back"))]);
    say("back again");
    await agent.notify(WS);
    const c = log().find((e) => e.type === "compacted" && e.reason === "idle");
    expect(c).toMatchObject({ idle_minutes: 61, summary: "RETURN SUMMARY" });
    expect(types().lastIndexOf("compacted")).toBeLessThan(types().lastIndexOf("turn_started"));
    expect(JSON.stringify(seen.at(-1))).toContain("back again");
  });

  it("size compaction failure does not stop the turn", async () => {
    const agent = setup({ contextLimit: () => 1000 });
    fill(5);
    say("now");
    fake.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "bad request" }),
      reply(fauxText("ok")),
    ]);
    await agent.notify(WS);
    expect(types().some((t) => t === "compacted")).toBe(false);
    expect(types().at(-1)).toBe("turn_ended");
  });
});

describe("failures", () => {
  it("retries a transient error and then succeeds", async () => {
    const delays: number[] = [];
    const agent = setup({ retry: { sleep: async (ms) => void delays.push(ms) } });
    fake.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" }),
      reply(fauxText("fine")),
    ]);
    say("hi");
    await agent.notify(WS);
    expect(delays).toEqual([1000]);
    expect(types()).not.toContain("error");
    expect(log().some((e) => e.type === "assistant_text")).toBe(true);
  });

  it("retries 3 times, then stops with an error event", async () => {
    const delays: number[] = [];
    const agent = setup({ retry: { sleep: async (ms) => void delays.push(ms) } });
    const bad = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 overloaded" });
    fake.setResponses([bad(), bad(), bad(), reply(fauxText("never"))]);
    say("hi");
    await agent.notify(WS);
    expect(delays).toEqual([1000, 2000]);
    expect(log().find((e) => e.type === "error")).toMatchObject({ code: "provider_error" });
    expect(types().slice(-2)).toEqual(["error", "turn_ended"]);
    expect(fake.getPendingResponseCount()).toBe(1);
    // Retry button: a new turn.
    await agent.retry(WS);
    expect(log().some((e) => e.type === "assistant_text")).toBe(true);
  });

  it("does not retry a non-retryable error", async () => {
    const delays: number[] = [];
    const agent = setup({ retry: { sleep: async (ms) => void delays.push(ms) } });
    fake.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid api key" })]);
    say("hi");
    await agent.notify(WS);
    expect(delays).toEqual([]);
    expect(types()).toContain("error");
  });
});

describe("review fixes", () => {
  it("recover: a paused turn answered but never resumed starts a turn", async () => {
    const first = setup();
    fake.setResponses([reply(fauxToolCall("oasis_ask_user", { id: "ask1" }, { id: "c1" }))]);
    say("start");
    await first.notify(WS);
    // The daemon logged the answer's result, then crashed before the next turn started.
    store.appendEvent(S, { type: "user_answer", ask: "ask1", source: "ios", text: "blue" } as never);
    store.appendEvent(S, { type: "tool_result", call: "c1", ok: true, bytes: 4, preview: "blue" });
    const second = setup();
    fake.setResponses([reply(fauxText("resumed"))]);
    expect(await second.recover({ resume: false })).toEqual([]);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(1);
    await second.recover({ resume: true });
    await second.whenIdle(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
    expect(log().some((e) => e.type === "assistant_text" && e.text === "resumed")).toBe(true);
  });

  it("quota error stops at once with resets_at", async () => {
    const delays: number[] = [];
    const agent = setup({ retry: { sleep: async (ms) => void delays.push(ms) } });
    fake.setResponses([
      fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 insufficient_quota: quota exceeded, resets at 2026-11-22T00:00:00Z" }),
      reply(fauxText("never")),
    ]);
    say("hi");
    await agent.notify(WS);
    expect(delays).toEqual([]);
    expect(log().find((e) => e.type === "error")).toMatchObject({
      code: "quota_exceeded", resets_at: "2026-11-22T00:00:00.000Z", message: expect.stringContaining("quota exceeded"),
    });
  });

  it("rate limit that outlasts the retries carries resets_at from retry-after", async () => {
    const agent = setup();
    const bad = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit, retry-after: 30" });
    fake.setResponses([bad(), bad(), bad()]);
    say("hi");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "error")).toMatchObject({
      code: "rate_limited", resets_at: new Date(clock.now().getTime() + 30_000).toISOString(),
    });
  });

  it("prices by request start, not completion", async () => {
    clock = fixedClock("2026-11-23T03:59:00.000Z"); // Monday, peak until 04:00
    setup(); // creates `fake`
    const ds = { ...fake.getModel(), provider: "deepseek", cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 } };
    const priced = new LeadAgent({
      store, clock, model: ds, tools: [],
      streamFn: (_m, c, o) => {
        clock.advance(2 * 60 * 1000); // the call ends at 04:01, off-peak
        return fake.provider.streamSimple(fake.getModel(), c, o);
      },
    });
    agents.push(priced);
    fake.setResponses([reply(fauxText("hi"))]);
    say("hi");
    await priced.notify(WS);
    expect(store.listUsage()[0]!.value).toMatchObject({ peak: true, cost_source: "estimated" });
  });

  it("the context names the plan proposed last, not the highest version across plans", async () => {
    const agent = setup();
    store.upsert("plans", "old@2", { id: "old", workspace: WS, version: 2, started: true, tasks: [] }, WS);
    store.upsert("plans", "new@1", { id: "new", workspace: WS, version: 1, started: false, tasks: [] }, WS);
    store.appendEvent(S, { type: "tool_call", call: "p1", tool: "oasis.propose_plan", input: { id: "new" } } as never);
    store.appendEvent(S, { type: "tool_result", call: "p1", ok: true, bytes: 0, preview: "" } as never);
    fake.setResponses([reply(fauxText("ok"))]);
    say("which plan?");
    await agent.notify(WS);
    expect(log().filter((e) => e.type === "context").at(-1)).toMatchObject({ plan: { id: "new", version: 1 } });
  });

  it("pushback comes from the logged context line", async () => {
    let level: "firm" | "gentle" = "firm";
    const agent = setup({ pushback: () => level });
    fake.setResponses([reply(fauxText("one")), reply(fauxText("SUM"))]);
    say("a");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "context")).toMatchObject({ pushback: "firm" });
    expect(JSON.stringify(seen[0]!.messages[0])).toContain(PUSHBACK_RULES.firm);
    for (let i = 0; i < 3; i++) {
      say(`more ${i}`);
      store.appendEvent(S, { type: "assistant_text", text: `r${i}` });
    }
    level = "gentle"; // changed live: the rebuilt prefix must still say firm
    await agent.compact(WS);
    const sys = JSON.stringify(seen.at(-1)!.messages[0]);
    expect(sys).toContain(PUSHBACK_RULES.firm);
    expect(sys).not.toContain(PUSHBACK_RULES.gentle);
  });

  it("publishes reply deltas on the bus and stores nothing for them", async () => {
    const bus = createBus<import("../core/interfaces.ts").BusTopics>();
    const deltas: { session: string; turn: number; text: string }[] = [];
    const lines: string[] = [];
    bus.on("delta", (d) => deltas.push(d));
    bus.on("event", (e) => lines.push(e.type));
    const agent = setup({ bus });
    fake.setResponses([reply(fauxText("Hello streaming world, this is a longer reply."))]);
    say("hi");
    await agent.notify(WS);
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.map((d) => d.text).join("")).toBe("Hello streaming world, this is a longer reply.");
    const started = log().find((e) => e.type === "turn_started")!;
    expect(deltas.every((d) => d.session === S && d.turn === started.seq)).toBe(true);
    expect(types()).toEqual(["user_message", "turn_started", "context", "assistant_text", "turn_ended"]);
    expect(lines).not.toContain("delta");
  });
});

describe("usage", () => {
  it("writes a priced usage row per request", async () => {
    const agent = setup();
    fake.setResponses([reply(fauxText("hi"))]);
    say("hi");
    await agent.notify(WS);
    const row = store.listUsage()[0]!.value as { kind: string; model: string; billing: string; cache_hit: number };
    expect(row).toMatchObject({ kind: "request", billing: "api" });
    expect(row.cache_hit).toBeGreaterThanOrEqual(0);
  });
});

describe("usage limits", () => {
  const limited = (text = "429 rate limit, retry-after: 600") => fauxAssistantMessage([], { stopReason: "error", errorMessage: text });

  it("parks at a limit with a known reset, ignores new messages, and resumes the turn at the reset", async () => {
    const timers: { fn: () => void; ms: number }[] = [];
    const agent = setup({ setTimer: (fn, ms) => void timers.push({ fn, ms }) });
    fake.setResponses([limited(), limited(), limited(), reply(fauxText("back after reset"))]);
    say("hi");
    await agent.notify(WS);
    const err = log().find((e) => e.type === "error");
    expect(err).toMatchObject({ code: "rate_limited", resume_at: new Date(clock.now().getTime() + 600_000).toISOString() });
    expect(timers.map((t) => t.ms)).toEqual([601_000]);
    say("are you there?");
    await agent.notify(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(1);
    clock.advance(601_000);
    timers[0]!.fn();
    await agent.whenIdle(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
    expect(log().some((e) => e.type === "assistant_text" && e.text === "back after reset")).toBe(true);
    // The resumed request still carries both messages.
    expect(JSON.stringify(seen.at(-1))).toContain("are you there?");
  });

  it("takes the reset from the lead's own plan windows when the error names none", async () => {
    const at = new Date(clock.now().getTime() + 3_600_000).toISOString();
    const agent = setup({ limitResetAt: () => at });
    fake.setResponses([limited("429 Too Many Requests"), limited("429 Too Many Requests"), limited("429 Too Many Requests")]);
    say("hi");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "error")).toMatchObject({ code: "rate_limited", resume_at: at });
  });

  it("an API key's limit error with no reset waits the short default; a plan with no known reset does not park", async () => {
    const agent = setup();
    fake.setResponses([limited("429 Too Many Requests"), limited("429 Too Many Requests"), limited("429 Too Many Requests")]);
    say("hi");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "error")).toMatchObject({ resume_at: new Date(clock.now().getTime() + API_LIMIT_WAIT_MS).toISOString() });
  });

  it("a subscription's limit error with no known reset does not park", async () => {
    const asked: string[] = [];
    const agent = setup({ billing: "subscription", limitResetAt: (b) => (asked.push(b), undefined) });
    fake.setResponses([limited("429 Too Many Requests"), limited("429 Too Many Requests"), limited("429 Too Many Requests")]);
    say("hi");
    await agent.notify(WS);
    expect(asked).toEqual(["subscription"]);
    expect(log().find((e) => e.type === "error")).not.toHaveProperty("resume_at");
  });

  it("a park whose reset has passed never blocks a new message", async () => {
    say("hi");
    store.appendEvent(S, { type: "turn_started", runtime: "oasis", model: "fake-lead", billing: "api", context_tokens: 0 });
    store.appendEvent(S, { type: "error", code: "rate_limited", resume_at: new Date(clock.now().getTime() - 60_000).toISOString() });
    store.appendEvent(S, { type: "turn_ended", tokens_in: 0, tokens_out: 0 });
    const agent = setup();
    fake.setResponses([reply(fauxText("hello again"))]);
    say("are you there?");
    await agent.notify(WS);
    expect(log().some((e) => e.type === "assistant_text" && e.text === "hello again")).toBe(true);
  });

  it("an error that is not a limit never parks", async () => {
    const agent = setup({ limitResetAt: () => new Date(clock.now().getTime() + 60_000).toISOString() });
    fake.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "invalid api key" }), reply(fauxText("ok"))]);
    say("hi");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "error")).not.toHaveProperty("resume_at");
    say("again");
    await agent.notify(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
  });

  it("switches to lead_fallback_model at once and back after the reset", async () => {
    const used: string[] = [];
    const agent = setup({
      streamFn: (m, c, o) => {
        used.push(m.id);
        seen.push(c as unknown as Context);
        return fake.provider.streamSimple(m, c, o);
      },
      fallback: () => ({ spec: "fake/fake-fallback", model: { ...fake.getModel(), id: "fake-fallback" }, streamFn: (m, c, o) => {
        used.push(m.id);
        return fake.provider.streamSimple(m, c, o);
      } }),
    });
    fake.setResponses([limited(), limited(), limited(), reply(fauxText("from fallback")), reply(fauxText("primary again"))]);
    say("hi");
    await agent.notify(WS);
    await agent.whenIdle(WS);
    expect(log().find((e) => e.type === "error")).toMatchObject({ fallback_model: "fake/fake-fallback" });
    expect(log().filter((e) => e.type === "turn_started").map((e) => (e as { model: string }).model)).toEqual(["fake-lead", "fake-fallback"]);
    clock.advance(601_000);
    say("later");
    await agent.notify(WS);
    expect(used.at(-1)).toBe("fake-lead");
    expect(log().some((e) => e.type === "assistant_text" && e.text === "primary again")).toBe(true);
  });

  it("restart: a parked session resumes when its reset passed, else arms a timer", async () => {
    say("hi");
    store.appendEvent(S, { type: "turn_started", runtime: "oasis", model: "fake-lead", billing: "api", context_tokens: 0 });
    store.appendEvent(S, { type: "error", code: "rate_limited", resume_at: new Date(clock.now().getTime() + 60_000).toISOString() });
    store.appendEvent(S, { type: "turn_ended", tokens_in: 0, tokens_out: 0 });
    const timers: number[] = [];
    const agent = setup({ setTimer: (_fn, ms) => void timers.push(ms) });
    await agent.recover({ resume: true });
    expect(timers).toEqual([61_000]);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(1);
    clock.advance(120_000);
    fake.setResponses([reply(fauxText("resumed"))]);
    await agent.recover({ resume: true });
    await agent.whenIdle(WS);
    expect(types().filter((t) => t === "turn_started")).toHaveLength(2);
  });
});
