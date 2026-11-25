// Tiered compaction and the decision log (daemon/agent-loop.md, "Compaction", "Decision log").

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, type Context, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentLogEvent } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import type { LeadTool } from "../core/index.ts";
import { Store } from "../store/index.ts";
import { createFakeProvider } from "../testing/index.ts";
import { compactSettings, shouldPrune, CACHE_COLD_MS } from "./compaction.ts";
import { activeDecisions, decisionsBrief, decisionsFrom, nextDecisionId } from "./decisions.ts";
import { searchHistory } from "./history.ts";
import { LeadAgent, type LeadDeps } from "./lead.ts";
import { buildRequest } from "./request.ts";
import { buildView, keptTailStart, pruneStub, summaryCut } from "./view.ts";

const WS = "w1";
const S = `agent:${WS}`;
let dir: string;
let store: Store;
let clock: ReturnType<typeof fixedClock>;
let fake: FauxProviderHandle;
let seen: Context[];
const agents: LeadAgent[] = [];

const big: LeadTool = {
  name: "oasis.big", description: "big", schema: { type: "object", properties: {} }, effect: "readOnly",
  run: async () => ({ ok: true, preview: "big", output: "y".repeat(8000) }),
};
const recorded: unknown[] = [];
const recordDecision: LeadTool = {
  name: "oasis.record_decision", description: "record", schema: { type: "object", properties: {} }, effect: "changesState",
  run: async (i) => {
    recorded.push(i);
    store.appendEvent(S, { type: "decision", id: nextDecisionId(store.readEvents(S) as AgentLogEvent[]), workspace: WS, title: (i as { title: string }).title, decision: "d", why: "w" });
    return { ok: true, preview: "recorded" };
  },
};

function setup(over: Partial<LeadDeps> = {}) {
  fake = createFakeProvider([]);
  const agent = new LeadAgent({
    store, clock, model: fake.getModel(), tools: [big, recordDecision],
    streamFn: (m, c, o) => {
      seen.push(c as unknown as Context);
      return fake.provider.streamSimple(m, c, o);
    },
    retry: { sleep: async () => undefined },
    ...over,
  });
  agents.push(agent);
  return agent;
}
const say = (text: string) => store.appendEvent(S, { type: "user_message", source: "ios", text });
const log = () => store.readEvents(S) as AgentLogEvent[];
const reply = (...b: Parameters<typeof fauxAssistantMessage>[0] extends infer T ? (T extends unknown[] ? T : [T]) : never) => fauxAssistantMessage(b as never);

/** n finished turns, each with a big tool result and a thinking block. */
function turns(n: number) {
  for (let i = 0; i < n; i++) {
    say(`ask ${i}`);
    store.appendEvent(S, { type: "thinking", visibility: "full", text: `think ${i}` });
    store.appendEvent(S, { type: "tool_call", call: `c${i}`, tool: "oasis.big", input: { path: `src/file${i}.ts` } });
    store.appendEvent(S, { type: "tool_result", call: `c${i}`, ok: true, bytes: 8000, preview: "big", output: "y".repeat(1200), spill: store.putBlob("tool-output", "y".repeat(8000)) });
    store.appendEvent(S, { type: "assistant_text", text: `done ${i} ${"w".repeat(300)}` });
  }
}
/** n plain turns: no tool output, so nothing to prune. */
function plain(n: number) {
  for (let i = 0; i < n; i++) {
    say(`ask ${i} ${"w".repeat(400)}`);
    store.appendEvent(S, { type: "assistant_text", text: `done ${i} ${"w".repeat(400)}` });
  }
}
const texts = (c: Context) => c.messages.map((m) => JSON.stringify(m.content)).join("\n");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-tiers-"));
  clock = fixedClock();
  store = new Store({ dataDir: dir, clock });
  seen = [];
  recorded.length = 0;
});
afterEach(async () => {
  for (const a of agents.splice(0)) await a.whenIdle(WS);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("pure rules", () => {
  it("shouldPrune: needs the prune point, then a cold cache or a margin", () => {
    const now = new Date("2026-11-22T12:00:00Z");
    const warm = now.getTime() - 60_000;
    const cold = now.getTime() - CACHE_COLD_MS;
    expect(shouldPrune(400, 1000, 0.5, cold, now)).toBe(false);
    expect(shouldPrune(550, 1000, 0.5, warm, now)).toBe(false); // warm cache, inside the margin
    expect(shouldPrune(650, 1000, 0.5, warm, now)).toBe(true); // margin crossed
    expect(shouldPrune(550, 1000, 0.5, cold, now)).toBe(true); // cold cache
    expect(shouldPrune(550, 1000, 0.5, undefined, now)).toBe(true);
  });

  it("compactSettings: defaults, range checks, summary model needs provider/model", () => {
    expect(compactSettings(undefined)).toEqual({ pruneRatio: 0.5, summaryRatio: 0.8, keepTurns: 4, keepTokens: 12_000, idleMinTokens: 60_000, idleMode: "before_cache_expiry" });
    expect(compactSettings({ compact_idle_min_tokens: 5_000, compact_idle_mode: "on_return" })).toMatchObject({ idleMinTokens: 5_000, idleMode: "on_return" });
    expect(compactSettings({ compact_idle_mode: "bogus" as never }).idleMode).toBe("before_cache_expiry");
    expect(compactSettings({ compact_prune_ratio: 0.9, compact_summary_ratio: 0.8 }).pruneRatio).toBeLessThan(0.8);
    expect(compactSettings({ compact_keep_turns: 1 }).keepTurns).toBe(4);
    expect(compactSettings({ compact_keep_turns: 101 }).keepTurns).toBe(4);
    expect(compactSettings({ compact_keep_tokens: 1_999 }).keepTokens).toBe(12_000);
    expect(compactSettings({ compact_keep_tokens: 200_001 }).keepTokens).toBe(12_000);
    expect(compactSettings({ compact_keep_tokens: 30_000 }).keepTokens).toBe(30_000);
    expect(compactSettings({ compact_model: "deepseek/deepseek-flash" }).model).toBe("deepseek/deepseek-flash");
    expect(compactSettings({ compact_model: "nope" }).model).toBeUndefined();
  });

  it("pruneStub names the tool and a short target", () => {
    expect(pruneStub("Read", { file_path: "src/a.ts" })).toBe("[output of Read src/a.ts removed — run it again to see it]");
    expect(pruneStub("oasis.list_tasks", {})).toBe("[output of oasis.list_tasks removed — run it again to see it]");
  });

  it("summaryCut: the tail is capped by turns and by tokens, and always holds the last turn", () => {
    turns(12); // a turn is about 2,100 tokens
    const view = buildView(log()).events;
    const users = view.map((e, i) => (e.type === "user_message" ? i : -1)).filter((i) => i >= 0);
    // Turn cap: 4 turns under a large budget.
    expect(summaryCut(view, 4, 200_000)).toBe(users[8]);
    // Token cap: 6,000 tokens fits 2 turns, not 3.
    expect(summaryCut(view, 10, 6_000)).toBe(users[10]);
    // A budget below one turn still keeps the last turn.
    expect(summaryCut(view, 10, 100)).toBe(users[11]);
    expect(view[summaryCut(view, 4, 12_000)]!.type).toBe("user_message");
    // Everything fits: nothing to summarize.
    expect(summaryCut(view, 100, 1_000_000)).toBe(0);
    expect(summaryCut(view.slice(0, 20), 10, 200_000)).toBe(0);
    expect(summaryCut(view.slice(0, 20), 1, 0)).toBeGreaterThan(0);
  });
});

describe("tier 1: prune", () => {
  it("rebuilds from the log: stubs old results, drops old thinking, keeps the tail verbatim", () => {
    turns(4);
    const evs = log();
    const point = evs.filter((e) => e.type === "user_message")[2]!.seq;
    store.appendEvent(S, { type: "compacted", reason: "prune", tokens_before: 1, tokens_after: 1, summary: "", prune_before_seq: point });
    const all = log();
    const req = buildRequest(all, {
      system: "S", tools: [], model: { api: "openai-completions", provider: "p", id: "m" }, wire: (n) => n, getBlob: (id: string) => store.getBlob(id),
      limits: { maxToolCalls: 40, maxTurnMs: 1e9 }, context: null,
    });
    const dump = JSON.stringify(req.messages);
    expect(dump).toContain("[output of oasis.big src/file0.ts removed — run it again to see it]");
    expect(dump).toContain("[output of oasis.big src/file1.ts removed");
    expect(dump).not.toContain("think 0");
    expect(dump).toContain("think 2");
    expect(dump).toContain("y".repeat(100)); // turns 2 and 3 keep their output
    expect(dump).toContain("ask 0"); // the user's messages are never pruned
    // The same log rebuilds the same request.
    expect(JSON.stringify(buildRequest(all, {
      system: "S", tools: [], model: { api: "openai-completions", provider: "p", id: "m" }, wire: (n) => n, getBlob: (id: string) => store.getBlob(id),
      limits: { maxToolCalls: 40, maxTurnMs: 1e9 }, context: null,
    }).messages)).toBe(dump);
  });

  it("never prunes the user's answers (ask_user results)", () => {
    say("hi");
    store.appendEvent(S, { type: "tool_call", call: "a1", tool: "oasis.ask_user", input: { id: "a1" } });
    store.appendEvent(S, { type: "tool_result", call: "a1", ok: true, bytes: 900, preview: "A".repeat(900) });
    say("two");
    store.appendEvent(S, { type: "compacted", reason: "prune", tokens_before: 1, tokens_after: 1, summary: "", prune_before_seq: 99 });
    const req = buildRequest(log(), {
      system: "S", tools: [], model: { api: "openai-completions", provider: "p", id: "m" }, wire: (n) => n, getBlob: (id: string) => store.getBlob(id),
      limits: { maxToolCalls: 40, maxTurnMs: 1e9 }, context: null,
    });
    expect(JSON.stringify(req.messages)).toContain("A".repeat(900));
  });

  it("runs at a turn boundary over the prune point, writes `compacted` reason prune and makes no model call", async () => {
    const agent = setup({ contextLimit: () => 6000, compact: () => ({ pruneRatio: 0.5, summaryRatio: 0.95, keepTurns: 2, keepTokens: 12_000 }) });
    turns(4);
    say("next");
    fake.setResponses([reply(fauxText("ok"))]);
    await agent.notify(WS);
    const prune = log().find((e) => e.type === "compacted");
    expect(prune).toMatchObject({ reason: "prune", summary: "" });
    expect((prune as { tokens_after: number; tokens_before: number }).tokens_after).toBeLessThan((prune as { tokens_before: number }).tokens_before);
    expect((prune as { pruned_results?: number }).pruned_results).toBeGreaterThan(0);
    expect(seen).toHaveLength(1); // only the turn's own request
    expect(texts(seen[0]!)).toContain("removed — run it again to see it");
  });

  it("waits while the cache is warm and the point is not crossed by the margin; prunes once it is cold", async () => {
    const agent = setup({ contextLimit: () => 40_000, compact: () => ({ pruneRatio: 0.15, summaryRatio: 0.95, keepTurns: 2, keepTokens: 12_000 }) });
    turns(4); // about 8.5K tokens: over 15% of the limit, under 25%
    say("next");
    fake.setResponses([reply(fauxText("ok")), reply(fauxText("ok again"))]);
    await agent.notify(WS);
    expect(log().some((e) => e.type === "compacted")).toBe(false);
    clock.advance(6 * 60 * 1000);
    say("later");
    await agent.notify(WS);
    expect(log().find((e) => e.type === "compacted")).toMatchObject({ reason: "prune" });
  });
});

describe("tier 2: rolling summary", () => {
  it("summarizes the older part, keeps the verbatim turns, records decisions first, folds the old summary in", async () => {
    const agent = setup({ contextLimit: () => 2200, compact: () => ({ pruneRatio: 0.5, summaryRatio: 0.8, keepTurns: 2, keepTokens: 12_000 }) });
    plain(6);
    say("now");
    fake.setResponses([
      reply(fauxToolCall("oasis_record_decision", { title: "Use SQLite", decision: "SQLite", why: "simple" })), // decision step
      reply(fauxText("SUMMARY ONE")),
      reply(fauxText("ok")),
    ]);
    await agent.notify(WS);
    const evs = log();
    const c = evs.find((e) => e.type === "compacted") as Extract<AgentLogEvent, { type: "compacted" }>;
    expect(c).toMatchObject({ reason: "size", summary: "SUMMARY ONE" });
    expect(c.keep_from_seq).toBeGreaterThan(0);
    expect(recorded).toHaveLength(1);
    expect(evs.findIndex((e) => e.type === "decision")).toBeLessThan(evs.findIndex((e) => e.type === "compacted"));
    // The summary call read only what it replaces: no event at or after keep_from_seq.
    const summaryCall = seen[1]!;
    expect(texts(summaryCall)).toContain("ask 0");
    expect(texts(summaryCall)).not.toContain("ask 5");
    // The request after compaction: summary, then the kept turns, then the live state with the decision.
    const last = seen.at(-1)!;
    expect(texts(last)).toContain("SUMMARY ONE");
    expect(texts(last)).not.toContain("ask 0");
    expect(texts(last)).toContain("ask 5");
    expect(texts(last)).toContain("d1: Use SQLite");
    expect(log().some((e) => e.type === "compacted" && e.reason === "prune")).toBe(false);
    // A second summary folds the first in: the first summary is in its input.
    for (let i = 0; i < 6; i++) {
      say(`more ${i} ${"z".repeat(300)}`);
      store.appendEvent(S, { type: "assistant_text", text: `r${i} ${"z".repeat(300)}` });
    }
    fake.setResponses([reply(fauxText("{}")), reply(fauxText("SUMMARY TWO"))]);
    const e2 = await agent.compact(WS);
    expect(e2?.summary).toBe("SUMMARY TWO");
    expect(texts(seen.at(-1)!)).toContain("SUMMARY ONE");
    const v = buildView(log());
    expect(v.summary).toBe("SUMMARY TWO");
  });

  it("a compact_model resolves through summaryModel and is named on the event", async () => {
    const cheap = createFakeProvider([]);
    cheap.setResponses([reply(fauxText("CHEAP SUMMARY"))]);
    const asked: string[] = [];
    const agent = setup({
      compact: () => ({ pruneRatio: 0.5, summaryRatio: 0.8, keepTurns: 2, keepTokens: 12_000, model: "cheap/mini" }),
      summaryModel: (spec) => {
        asked.push(spec);
        return { model: cheap.getModel(), streamFn: (m, c, o) => cheap.provider.streamSimple(m, c, o) };
      },
    });
    turns(4);
    const e = await agent.compact(WS);
    expect(asked).toEqual(["cheap/mini"]);
    expect(e).toMatchObject({ summary: "CHEAP SUMMARY" });
    expect(e!.summary_model).toContain("/");
    expect(seen).toHaveLength(1); // the lead's own model was only asked for the decision step
  });

  it("idle runs tier 1 then tier 2", async () => {
    const agent = setup({ minIdleTokens: 100, compact: () => ({ pruneRatio: 0.5, summaryRatio: 0.8, keepTurns: 2, keepTokens: 12_000 }) });
    turns(5);
    clock.advance(49 * 60 * 1000);
    expect(await agent.idleSweep()).toBe(0); // under 50 minutes
    clock.advance(2 * 60 * 1000);
    fake.setResponses([reply(fauxText("none")), reply(fauxText("IDLE SUMMARY"))]);
    expect(await agent.idleSweep()).toBe(1);
    const reasons = log().filter((e) => e.type === "compacted").map((e) => (e as { reason: string }).reason);
    expect(reasons).toEqual(["prune", "idle"]);
    expect(await agent.idleSweep()).toBe(0);
  });
});

describe("decision log", () => {
  const dec = (id: string, title: string) =>
    store.appendEvent(S, { type: "decision", id, workspace: WS, title, decision: `do ${title}`, why: "because", rejected: ["other"], source_seq: [1] });

  it("derives status from the log: only the user's updates change it, history is kept", () => {
    say("a");
    dec("d1", "One");
    dec("d2", "Two");
    store.appendEvent(S, { type: "decision_updated", id: "d1", status: "retired", note: "obsolete", source: "ios" });
    expect(decisionsFrom(log()).map((d) => [d.id, d.status])).toEqual([["d1", "retired"], ["d2", "active"]]);
    expect(decisionsFrom(log())[0]).toMatchObject({ note: "obsolete" });
    store.appendEvent(S, { type: "decision_updated", id: "d1", status: "active", source: "ios" });
    expect(activeDecisions(log()).map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(nextDecisionId(log())).toBe("d3");
    expect(log().filter((e) => e.type === "decision_updated")).toHaveLength(2);
  });

  it("every request lists active decisions in the live state, after the cached prefix", () => {
    say("a");
    dec("d1", "One");
    store.appendEvent(S, { type: "context", tasks: [], prs: [], plan: null, plan_limits: [], pending: { asks: [], approvals: [], memory: [] } });
    const opts = { system: "S", tools: [], model: { api: "openai-completions" as const, provider: "p", id: "m" }, wire: (n: string) => n, getBlob: (id: string) => store.getBlob(id), limits: { maxToolCalls: 40, maxTurnMs: 1e9 } };
    const before = buildRequest(log(), opts).messages;
    expect(JSON.stringify(before.at(-1))).toContain("d1: One: do One");
    // A new decision changes only the last message.
    dec("d2", "Two");
    store.appendEvent(S, { type: "context", tasks: [], prs: [], plan: null, plan_limits: [], pending: { asks: [], approvals: [], memory: [] } });
    const after = buildRequest(log(), opts).messages;
    expect(after.slice(0, -1)).toEqual(before.slice(0, -1));
    expect(JSON.stringify(after.at(-1))).toContain("d2: Two");
    store.appendEvent(S, { type: "decision_updated", id: "d1", status: "retired", source: "ios" });
    expect(JSON.stringify(buildRequest(log(), opts).messages.at(-1))).not.toContain("d1: One");
  });

  it("worker brief block: active decisions only, export note when on", () => {
    say("a");
    dec("d1", "One");
    dec("d2", "Two");
    store.appendEvent(S, { type: "decision_updated", id: "d2", status: "retired", source: "ios" });
    const brief = decisionsBrief(log(), false);
    expect(brief).toContain("d1 One");
    expect(brief).not.toContain("d2");
    expect(brief).not.toContain("docs/decisions.md");
    const exp = decisionsBrief(log(), true);
    expect(exp).toContain("docs/decisions.md");
    expect(exp).toContain("Retired: d2 Two");
    expect(decisionsBrief([], true)).toBe("");
  });
});

describe("search_history", () => {
  it("finds old messages, tool output (from the blob) and decisions with seq and time; all terms must match", () => {
    say("we should use postgres for billing");
    store.appendEvent(S, { type: "tool_call", call: "c1", tool: "Read", input: { file_path: "a.ts" } });
    const spill = store.putBlob("tool-output", `${"x".repeat(900)} the migration lives in db/0001.sql`);
    store.appendEvent(S, { type: "tool_result", call: "c1", ok: true, bytes: 950, preview: "x…", spill });
    store.appendEvent(S, { type: "decision", id: "d1", workspace: WS, title: "Billing store", decision: "Postgres", why: "reports" });
    const blob = (id: string) => store.getBlob(id)?.toString("utf8");
    const hits = searchHistory(log(), "postgres billing", 10, blob);
    expect(hits.map((h) => h.kind)).toEqual(expect.arrayContaining(["user_message"]));
    expect(hits.every((h) => h.seq > 0 && h.ts.length > 0)).toBe(true);
    const mig = searchHistory(log(), "migration", 10, blob);
    expect(mig).toHaveLength(1);
    expect(mig[0]!.kind).toBe("tool_result Read");
    expect(mig[0]!.snippet).toContain("db/0001.sql");
    expect(searchHistory(log(), "postgres nonexistentword", 10, blob)).toEqual([]);
    expect(searchHistory(log(), "billing", 1, blob)).toHaveLength(1);
  });
});
