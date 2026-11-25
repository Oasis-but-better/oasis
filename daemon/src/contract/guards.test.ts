import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  COMMAND_NAMES, QUEUEABLE_COMMANDS, parseAgentEvent, parseClientFrame, parseLogEvent, parseServerFrame,
  parseWorkerEvent,
} from "./index.ts";

const lines = readFileSync(new URL("../../../docs/cadence-agent-session.jsonl", import.meta.url), "utf8")
  .split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

describe("session log guards", () => {
  it("accepts every line of the example log", () => {
    const bad = lines.map((l) => ({ l, r: parseLogEvent(l) })).filter((x) => !x.r.ok);
    expect(bad.map((b) => JSON.stringify(b.l))).toEqual([]);
  });

  it("picks the union by session prefix", () => {
    const agent = lines.filter((l) => String(l.session).startsWith("agent:"));
    const worker = lines.filter((l) => String(l.session).startsWith("worker:"));
    expect(agent.length).toBeGreaterThan(0);
    expect(agent.every((l) => parseAgentEvent(l).ok)).toBe(true);
    expect(worker.every((l) => parseWorkerEvent(l).ok)).toBe(true);
    expect(parseWorkerEvent(agent[0]).ok).toBe(false);
  });

  it("rejects bad lines", () => {
    const base = { seq: 1, ts: "t", session: "agent:x" };
    expect(parseLogEvent({ ...base, type: "nope" }).ok).toBe(false);
    expect(parseLogEvent({ ...base, type: "user_message", source: "ios" }).ok).toBe(false);
    expect(parseLogEvent({ ...base, session: "bogus", type: "assistant_text", text: "x" }).ok).toBe(false);
    expect(parseLogEvent({ ...base, type: "thinking", visibility: "full", text: "x", tokens: 3, replay: "b1" }).ok).toBe(true);
  });
});

describe("updated agent events", () => {
  const base = { seq: 1, ts: "t", session: "agent:x" };
  const call = (input: unknown) => parseLogEvent({ ...base, type: "tool_call", call: "c", tool: "oasis.ask_user", input });
  it("checks compacted and context fields", () => {
    expect(parseLogEvent({ ...base, type: "compacted", reason: "idle", idle_minutes: 61, tokens_before: 9, tokens_after: 2, summary: "s" }).ok).toBe(true);
    expect(parseLogEvent({ ...base, type: "compacted", reason: "idle", summary: "s" }).ok).toBe(false);
    const ctx = { tasks: [], prs: [], plan: null, plan_limits: [], pending: { asks: [], approvals: [], memory: [] } };
    expect(parseLogEvent({ ...base, type: "context", ...ctx }).ok).toBe(true);
    expect(parseLogEvent({ ...base, type: "context", ...ctx, pending: undefined }).ok).toBe(false);
  });
  it("accepts 1 to 3 ask questions and the legacy form", () => {
    const q = { question: "q", options: ["a"] };
    expect(call({ id: "a", questions: [q] }).ok).toBe(true);
    expect(call({ id: "a", questions: [q, q, q, q] }).ok).toBe(false);
    expect(call({ id: "a", questions: [] }).ok).toBe(false);
    expect(call({ id: "a", question: "q", options: ["a"] }).ok).toBe(true);
    expect(call({ id: "a" }).ok).toBe(false);
  });
});

describe("frame guards", () => {
  it("parses hello and commands", () => {
    expect(parseClientFrame('{"type":"hello","token":"t","app_version":"0.1.0","cursors":{"agent:cadence":71}}').ok).toBe(true);
    expect(parseClientFrame('{"type":"hello","app_version":"0.1.0","cursors":{}}').ok).toBe(true);
    expect(parseClientFrame('{"type":"hello","token":5,"app_version":"0.1.0","cursors":{}}').ok).toBe(false);
    const cmd = parseClientFrame({ type: "command", id: "u1", cmd: "pr.merge", args: { pr: 61, method: "squash" } });
    expect(cmd.ok).toBe(true);
    expect(parseClientFrame({ type: "command", id: "u1", cmd: "pr.merge", args: { pr: "61" } }).ok).toBe(false);
    expect(parseClientFrame({ type: "command", id: "u1", cmd: "nope", args: {} }).ok).toBe(false);
    expect(parseClientFrame("not json").ok).toBe(false);
  });

  it("parses server frames", () => {
    expect(parseServerFrame({ type: "ack", id: "u1", ok: true }).ok).toBe(true);
    expect(parseServerFrame({ type: "error", code: "unpaired" }).ok).toBe(true);
    expect(parseServerFrame({ type: "state", entity: "task", id: "44", value: null }).ok).toBe(true);
    expect(parseServerFrame({ type: "dictation", id: "d1", draft: "hel" }).ok).toBe(true);
    expect(parseServerFrame({ type: "event", event: lines[0] }).ok).toBe(true);
    for (const entity of ["lead_account", "tool", "stats", "lead_catalog", "worker_cli"]) {
      expect(parseServerFrame({ type: "state", entity, id: "x", value: null }).ok).toBe(true);
    }
    expect(parseServerFrame({ type: "state", entity: "bogus", id: "1", value: 1 }).ok).toBe(false);
  });

  it("parses paired and bad_code", () => {
    const machine = { id: "mac-mini", model: "Mac mini", version: "0.1.0" };
    expect(parseServerFrame({ type: "paired", token: "t", machine }).ok).toBe(true);
    expect(parseServerFrame({ type: "paired", token: "t" }).ok).toBe(false);
    expect(parseServerFrame({ type: "error", code: "bad_code" }).ok).toBe(true);
  });

  it("queues exactly the commands protocol.md marks Yes", () => {
    expect([...QUEUEABLE_COMMANDS].sort()).toEqual(
      ["approval.allow", "approval.deny", "ask.answer", "attachment.upload", "chat.send", "pr.request_changes", "task.approve", "task.deny", "task.note", "task.steer"],
    );
    for (const c of QUEUEABLE_COMMANDS) expect(COMMAND_NAMES).toContain(c);
  });
});

describe("agent_model and context_limit args", () => {
  const frame = (cmd: string, args: unknown) => parseClientFrame({ type: "command", id: "1", cmd, args });
  it("accepts them and rejects wrong types", () => {
    expect(frame("workspace.update", { workspace: "w", agent_model: "deepseek-flash", context_limit: 300000 }).ok).toBe(true);
    expect(frame("workspace.update", { workspace: "w", context_limit: null }).ok).toBe(true);
    expect(frame("workspace.update", { workspace: "w", context_limit: "big" }).ok).toBe(false);
    expect(frame("settings.update", { agent_model: "deepseek-flash" }).ok).toBe(true);
    expect(frame("settings.update", { agent_model: 3 }).ok).toBe(false);
    expect(frame("workspace.create", { name: "n", source: { kind: "new", repo: "a/b" }, agent_provider: "deepseek", agent_model: "deepseek-flash", worker_provider: "codex" }).ok).toBe(true);
  });
});

describe("live runtime commands", () => {
  const frame = (cmd: string, args: unknown) => parseClientFrame({ type: "command", id: "1", cmd, args });
  it("task.approve, task.deny, task.steer, task.interrupt", () => {
    expect(frame("task.approve", { task: 1, request: "r1" }).ok).toBe(true);
    expect(frame("task.approve", { task: 1, request: "r1", scope: "session" }).ok).toBe(true);
    expect(frame("task.approve", { task: 1, request: "r1", scope: "forever" }).ok).toBe(false);
    expect(frame("task.approve", { task: 1 }).ok).toBe(false);
    expect(frame("task.deny", { task: 1, request: "r1", note: "no" }).ok).toBe(true);
    expect(frame("task.steer", { task: 1, text: "use pnpm" }).ok).toBe(true);
    expect(frame("task.steer", { task: 1 }).ok).toBe(false);
    expect(frame("task.interrupt", { task: 1 }).ok).toBe(true);
    expect(frame("task.interrupt", { task: "1" }).ok).toBe(false);
  });
  it("permission modes, efforts and the Claude runtime setting", () => {
    expect(frame("plan.start", { plan: "p", version: 1, permission: "approval-required" }).ok).toBe(true);
    expect(frame("plan.start", { plan: "p", version: 1, permission: "yolo" }).ok).toBe(false);
    expect(frame("task.retry", { task: 1, permission: "full" }).ok).toBe(true);
    expect(frame("settings.update", { worker_efforts: { codex: "high", "claude-code": null } }).ok).toBe(true);
    expect(frame("settings.update", { claude_runtime: "print" }).ok).toBe(true);
    expect(frame("settings.update", { claude_runtime: "other" }).ok).toBe(false);
  });
  it("worker events from live runtimes", () => {
    const ev = (body: unknown) => parseServerFrame({ type: "event", event: { session: "worker:1", seq: 1, ts: "2026-11-25T00:00:00Z", ...(body as object) } });
    expect(ev({ type: "approval_request", request: "r1", kind: "command", title: "npm publish", scopes: ["once"] }).ok).toBe(true);
    expect(ev({ type: "approval_answer", request: "r1", decision: "approve", scope: "once", source: "policy" }).ok).toBe(true);
    expect(ev({ type: "interrupted", source: "ios" }).ok).toBe(true);
    expect(ev({ type: "approval_request", request: "r1", kind: "command", scopes: ["once"] }).ok).toBe(false);
    expect(ev({ type: "approval_answer", request: "r1", decision: "maybe" }).ok).toBe(false);
    expect(ev({ type: "message", role: "user", text: "x", steer: true }).ok).toBe(true);
  });
});
