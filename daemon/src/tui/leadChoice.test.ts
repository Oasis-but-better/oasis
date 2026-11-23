import { describe, expect, it } from "vitest";
import { applyFrame, emptyState } from "./client.ts";
import type { Ack, Commander } from "./client.ts";
import { chatView, askAnswers } from "./chatView.ts";
import { liveCheck, saveKey, saveLead } from "./leadChoice.ts";
import type { LogEvent, ServerFrame } from "../contract/index.ts";

function recorder(reply: (cmd: string) => Ack = () => ({ ok: true })) {
  const calls: { cmd: string; args: unknown }[] = [];
  const c: Commander = { command: async (cmd, args) => (calls.push({ cmd, args }), reply(cmd)) };
  return { c, calls };
}

describe("saving the lead", () => {
  it("sends provider, model and context_limit in one settings.update", async () => {
    const { c, calls } = recorder();
    await saveLead(c, { provider: "deepseek", model: "deepseek-flash", contextLimit: 800_000 });
    expect(calls).toEqual([{ cmd: "settings.update", args: { agent_provider: "deepseek", agent_model: "deepseek-flash", context_limit: 800_000 } }]);
  });
  it("throws the daemon's error", async () => {
    const { c } = recorder(() => ({ ok: false, error: "invalid args for settings.update" }));
    await expect(saveLead(c, { provider: "x", model: "y", contextLimit: 1 })).rejects.toThrow(/invalid args/);
  });
  it("a key goes out only as apikey.set, and an error message never contains it", async () => {
    const { c, calls } = recorder(() => ({ ok: false, error: "could not store the deepseek key in the Keychain" }));
    await expect(saveKey(c, "deepseek", "sk-topsecret")).rejects.not.toThrow(/sk-topsecret/);
    expect(calls).toEqual([{ cmd: "apikey.set", args: { provider: "deepseek", key: "sk-topsecret" } }]);
  });
});

describe("live check", () => {
  const now = () => "2026-11-21T10:00:00.000Z";
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const ok = { is_available: true, balance_infos: [{ currency: "USD", total_balance: "4.20", granted_balance: "0", topped_up_balance: "4.20" }] };

  it("DeepSeek: the balance call, with the key as a bearer token", async () => {
    let seen: { url: string; auth: string } | undefined;
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, auth: (init.headers as Record<string, string>).Authorization! };
      return new Response(JSON.stringify(ok));
    }) as unknown as typeof fetch;
    const r = await liveCheck("deepseek", "sk-1", f, now);
    expect(r).toEqual({ ok: true, detail: "key works, balance 4.2 USD" });
    expect(seen).toEqual({ url: "https://api.deepseek.com/user/balance", auth: "Bearer sk-1" });
  });
  it("DeepSeek: a rejected key and a network failure do not echo the key", async () => {
    expect(await liveCheck("deepseek", "sk-1", reply(401, {}), now)).toEqual({ ok: false, detail: "DeepSeek rejected the key (401)" });
    const boom = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    const r = await liveCheck("deepseek", "sk-secret", boom, now);
    expect(r.ok).toBe(false);
    expect(r.detail).not.toContain("sk-secret");
  });
  it("other providers make no network call", async () => {
    const boom = (async () => { throw new Error("no network in tests"); }) as unknown as typeof fetch;
    expect((await liveCheck("anthropic", "k", boom, now)).ok).toBe(true);
  });
});

// ---- the chat view ----

const ev = (seq: number, session: string, body: Record<string, unknown>): ServerFrame =>
  ({ type: "event", event: { seq, ts: `2026-11-21T10:00:${String(seq).padStart(2, "0")}.000Z`, session, ...body } as unknown as LogEvent });

describe("chat view", () => {
  const S = "agent:pebble";
  it("appends deltas of one turn, restarts on a new turn, and drops them when the reply is final", () => {
    const s = emptyState();
    applyFrame(s, { type: "delta", session: S, turn: 3, text: "Hel" });
    applyFrame(s, { type: "delta", session: S, turn: 3, text: "lo" });
    expect(chatView(s, "pebble").streaming).toBe("Hello");
    applyFrame(s, { type: "delta", session: S, turn: 9, text: "Next" });
    expect(chatView(s, "pebble").streaming).toBe("Next");
    applyFrame(s, ev(1, S, { type: "assistant_text", text: "Next reply" }));
    const v = chatView(s, "pebble");
    expect(v.streaming).toBeUndefined();
    expect(v.rows).toEqual([{ kind: "agent", text: "Next reply" }]);
  });

  it("ignores a replayed event it already has", () => {
    const s = emptyState();
    expect(applyFrame(s, ev(1, S, { type: "user_message", source: "ios", text: "hi" }))).toBe(true);
    expect(applyFrame(s, ev(1, S, { type: "user_message", source: "ios", text: "hi" }))).toBe(false);
    expect(chatView(s, "pebble").rows).toHaveLength(1);
  });

  it("shows tool rows that finish, and an ask card that closes on its answer", () => {
    const s = emptyState();
    applyFrame(s, ev(1, S, { type: "turn_started", runtime: "oasis", model: "m", billing: "api", context_tokens: 1 }));
    applyFrame(s, ev(2, S, { type: "tool_call", call: "c1", tool: "Read", input: { path: "a.ts" } }));
    expect(chatView(s, "pebble").rows[0]).toMatchObject({ kind: "tool", status: "running", summary: "a.ts" });
    applyFrame(s, ev(3, S, { type: "tool_result", call: "c1", ok: true, preview: "x" }));
    expect(chatView(s, "pebble").rows[0]).toMatchObject({ kind: "tool", status: "ok" });
    applyFrame(s, ev(4, S, { type: "tool_call", call: "c2", tool: "oasis.ask_user", input: { id: "q1", questions: [{ question: "Which?", options: ["a", "b"] }] } }));
    const open = chatView(s, "pebble");
    expect(open.card).toMatchObject({ kind: "ask", call: "q1", open: true });
    expect(open.busy).toBe(true);
    applyFrame(s, ev(5, S, { type: "user_answer", ask: "q1", source: "ios", answers: [{ text: "a" }] }));
    expect(chatView(s, "pebble").card).toBeUndefined();
  });

  it("plan, approval and memory cards", () => {
    const s = emptyState();
    applyFrame(s, ev(1, S, { type: "tool_call", call: "p", tool: "oasis.propose_plan", input: { id: "pl", tasks: [{ title: "T", repo: "o/r", criteria: ["c"] }] } }));
    applyFrame(s, { type: "state", entity: "plan", id: "pl:1", value: { id: "pl", workspace: "pebble", version: 1, started: false, tasks: [] } });
    expect(chatView(s, "pebble").card).toMatchObject({ kind: "plan", id: "pl", version: 1, started: false, open: true });
    applyFrame(s, { type: "state", entity: "plan", id: "pl:1", value: { id: "pl", workspace: "pebble", version: 1, started: true, tasks: [] } });
    expect(chatView(s, "pebble").card).toBeUndefined();

    applyFrame(s, { type: "state", entity: "task", id: "7", value: { id: 7, workspace: "pebble", title: "W", branch: "b", check_command: "", status: { kind: "waiting", command: "rm x" }, turn: 1, criteria: [], provider: "antigravity" } });
    applyFrame(s, ev(2, S, { type: "tool_call", call: "a", tool: "oasis.request_approval", input: { id: "ap1", task: 7, command: "rm x" } }));
    expect(chatView(s, "pebble").card).toMatchObject({ kind: "approval", task: 7, open: true });
    applyFrame(s, ev(1, "worker:7", { type: "approval_needed", call: "call_42", command: "rm x" }));
    expect(chatView(s, "pebble").card).toMatchObject({ kind: "approval", call: "ap1", workerCall: "call_42" });
    applyFrame(s, { type: "state", entity: "task", id: "7", value: { id: 7, workspace: "pebble", title: "W", branch: "b", check_command: "", status: { kind: "running", phase: "build" }, turn: 1, criteria: [], provider: "antigravity" } });
    expect(chatView(s, "pebble").card).toBeUndefined();
    expect(chatView(s, "pebble").workers[0]!.status).toEqual({ kind: "running", phase: "build" });

    applyFrame(s, ev(3, S, { type: "tool_call", call: "m", tool: "oasis.propose_memory", input: { id: "mem1", note: "use pnpm", reason: "r" } }));
    expect(chatView(s, "pebble").card).toMatchObject({ kind: "memory", note: "use pnpm" });
  });

  it("each plan row keeps its own version; only the latest is open", () => {
    const s = emptyState();
    const t1 = [{ title: "One", repo: "o/r", criteria: ["a"] }];
    const t2 = [{ title: "Two", repo: "o/r", criteria: ["b"] }];
    applyFrame(s, ev(1, S, { type: "tool_call", call: "p1", tool: "oasis.propose_plan", input: { id: "pl", tasks: t1 } }));
    applyFrame(s, ev(2, S, { type: "tool_call", call: "p2", tool: "oasis.propose_plan", input: { id: "pl", tasks: t2 } }));
    applyFrame(s, { type: "state", entity: "plan", id: "pl:1", value: { id: "pl", workspace: "pebble", version: 1, started: false, tasks: t1 } });
    applyFrame(s, { type: "state", entity: "plan", id: "pl:2", value: { id: "pl", workspace: "pebble", version: 2, started: false, tasks: t2 } });
    const plans = chatView(s, "pebble").rows.filter((r) => r.kind === "plan");
    expect(plans.map((r) => [r.kind === "plan" && r.version, r.kind === "plan" && r.open])).toEqual([[1, false], [2, true]]);
    expect(chatView(s, "pebble").card).toMatchObject({ kind: "plan", version: 2 });
  });

  it("builds ask.answer args from picks and typed text", () => {
    const card = { kind: "ask" as const, call: "q", open: true, questions: [{ question: "A?", options: ["x", "y"], multi: false }, { question: "B?", options: ["p", "q"], multi: true }] };
    expect(askAnswers(card, [{ pick: [1] }, { pick: [0, 1] }])).toEqual([{ question: "A?", pick: 1, text: "y" }, { question: "B?", text: "p, q" }]);
    expect(askAnswers(card, [{ text: "free" }, { pick: [] }])[0]).toEqual({ question: "A?", text: "free" });
  });

  it("folds state frames: workspace upsert and removal, settings", () => {
    const s = emptyState();
    applyFrame(s, { type: "state", entity: "workspace", id: "w", value: { id: "w", name: "W" } });
    expect(s.workspaces).toHaveLength(1);
    applyFrame(s, { type: "state", entity: "workspace", id: "w", value: null });
    expect(s.workspaces).toHaveLength(0);
    applyFrame(s, { type: "state", entity: "setting", id: "settings", value: { agent_provider: "deepseek" } });
    expect(s.settings.agent_provider).toBe("deepseek");
  });
});
