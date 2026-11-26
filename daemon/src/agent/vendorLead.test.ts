// The vendor lead end to end with a fake vendor runtime: the fake starts the real MCP bridge from the session spec
// and calls Oasis's tools over it, as Claude Code or Codex would. No vendor CLI runs.

import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentLogEvent, WorkerEvent, Workspace } from "../contract/index.ts";
import { createBus, type BusTopics } from "../core/index.ts";
import { createOasisTools } from "../tools/oasis.ts";
import { kit, type Kit } from "../tools/testkit.ts";
import type { ServiceResult, WorkerService } from "../tools/workerService.ts";
import { CLAUDE_SDK_CAPS } from "../workers/capabilities.ts";
import type { AgentRuntime, McpServer, RuntimeEvent, RuntimeSession, RuntimeSink, SessionAnswer, SessionSpec } from "../workers/runtime.ts";
import { CORE_PROMPT } from "./prompt.ts";
import { isOasisCall, LeadMcpHost } from "./mcp.ts";
import { PAUSED_TEXT, VendorLead } from "./vendorLead.ts";

type Json = Record<string, unknown>;

/** A stdio MCP client over the server a session was given. */
class McpClient {
  private next = 0;
  private readonly waiting = new Map<number, (m: Json) => void>();
  private readonly proc: ChildProcess;

  constructor(server: McpServer) {
    this.proc = spawn(server.command, server.args ?? [], { stdio: ["pipe", "pipe", "inherit"] });
    createInterface({ input: this.proc.stdout! }).on("line", (line) => {
      const m = JSON.parse(line) as Json;
      this.waiting.get(m.id as number)?.(m);
    });
  }

  request(method: string, params: unknown = {}): Promise<Json> {
    const id = ++this.next;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async call(name: string, args: Json): Promise<{ text: string; isError: boolean }> {
    const r = (await this.request("tools/call", { name, arguments: args })).result as { content: { text: string }[]; isError: boolean };
    return { text: r.content[0]!.text, isError: r.isError };
  }

  close(): void {
    this.proc.kill();
  }
}

interface Ctx {
  emit(e: RuntimeEvent): void;
  event(e: WorkerEvent): void;
  mcp: McpClient;
  end(): void;
}

/** A vendor that plays one scripted function per turn. */
class FakeRuntime implements AgentRuntime {
  readonly provider = "claude-code" as const;
  readonly opens: SessionSpec[] = [];
  readonly prompts: string[] = [];
  readonly answers: { request: string; answer: SessionAnswer }[] = [];
  readonly clients: McpClient[] = [];
  done: Promise<void> = Promise.resolve();

  constructor(private readonly turns: ((c: Ctx) => Promise<void>)[]) {}

  capabilities() {
    return CLAUDE_SDK_CAPS;
  }

  async readLimits() {
    return [];
  }

  open(spec: SessionSpec, sink: RuntimeSink): RuntimeSession {
    this.opens.push(spec);
    const mcp = new McpClient(spec.mcpServers![0]!);
    this.clients.push(mcp);
    const ready = mcp.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake" } });
    let alive = true;
    const rt = this;
    return {
      async startTurn(text) {
        rt.prompts.push(text);
        const script = rt.turns.shift();
        if (!script) throw new Error("no scripted turn left");
        const outcome = { finished: true, summary: "", blocked: [], failed: false };
        rt.done = (async () => {
          await ready;
          await script({ emit: sink, event: (event) => sink({ kind: "event", event }), mcp, end: () => sink({ kind: "turn_end", outcome }) });
        })();
      },
      async steer() {},
      async interrupt() {},
      async respond(request, answer) {
        rt.answers.push({ request, answer });
      },
      async close() {
        alive = false;
        mcp.close();
      },
      sessionId: () => undefined,
      alive: () => alive,
    };
  }

  closeAll(): void {
    for (const c of this.clients) c.close();
  }
}

function fakeWorkers() {
  const calls: { fn: string; args: unknown[] }[] = [];
  const svc = Object.fromEntries(
    (["start", "message", "stop", "handoff", "runCheck", "listTasks", "readTask", "readEvidence"] as const).map((fn) => [
      fn, async (...args: unknown[]): Promise<ServiceResult> => (calls.push({ fn, args }), { ok: true, text: fn === "start" ? "Task 7 (plan task 1) queued" : `${fn} done` }),
    ]),
  ) as unknown as WorkerService;
  return { svc, calls };
}

let k: Kit;
let host: LeadMcpHost | undefined;
const runtimes: FakeRuntime[] = [];
afterEach(async () => {
  for (const r of runtimes.splice(0)) r.closeAll();
  await host?.close();
  host = undefined;
  k?.close();
});

function setup(rt: FakeRuntime, workers = fakeWorkers()) {
  runtimes.push(rt);
  host ??= new LeadMcpHost(k.store.dataDir);
  const bus = createBus<BusTopics>();
  const lead = new VendorLead({
    store: k.store, clock: { now: () => new Date() }, bus, tools: createOasisTools({ workers: workers.svc, handlers: [], bus }),
    provider: "claude-code", runtime: rt, mcp: host, rawDir: join(k.dir, "raw"),
  });
  return { lead, workers };
}

const log = (): AgentLogEvent[] => k.store.readEvents("agent:ws1") as AgentLogEvent[];
const say = (text: string) => k.store.appendEvent("agent:ws1", { type: "user_message", source: "ios", text });

describe("vendor lead", () => {
  it("runs a turn: vendor reads, Oasis tools over MCP, the same lead events in the log", async () => {
    k = kit();
    let listed: string[] = [];
    let started: { text: string; isError: boolean } | undefined;
    const rt = new FakeRuntime([
      async (c) => {
        c.emit({ kind: "session", id: "vs-1" });
        listed = ((await c.mcp.request("tools/list")).result as { tools: { name: string }[] }).tools.map((t) => t.name);
        c.event({ type: "message", role: "assistant", text: "Looking at the repo." });
        c.event({ type: "tool_call", kind: "read", target: "/ws/app/README.md", vendor_tool: "Read", call: "r1" });
        c.event({ type: "tool_result", ok: true, summary: "12 lines", output: "# App", call: "r1" });
        c.event({ type: "tool_call", kind: "other", target: "", vendor_tool: "mcp__oasis__start_worker", call: "m1" });
        started = await c.mcp.call("start_worker", { task: 1, title: "Add login", repo: "me/app", branch: "task/1-login", provider: "codex" });
        c.event({ type: "tool_result", ok: true, summary: "done", call: "m1" });
        c.event({ type: "usage", tokens_in: 1200, tokens_out: 80 });
        c.event({ type: "message", role: "assistant", text: "Started task 7." });
        c.end();
      },
    ]);
    const { lead, workers } = setup(rt);
    say("Build the login page");
    await lead.notify("ws1");
    await rt.done;
    await lead.whenIdle("ws1");

    expect(listed).toContain("start_worker");
    expect(listed).toContain("ask_user");
    expect(listed).not.toContain("Read");
    expect(started).toEqual({ text: "Task 7 (plan task 1) queued", isError: false });
    expect(workers.calls.map((c) => c.fn)).toEqual(["start"]);

    const spec = rt.opens[0]!;
    expect(spec.readOnly).toBe(true);
    expect(spec.permission).toBe("approval-required");
    expect(spec.cwd).toBe((k.store.get<Workspace>("workspaces", "ws1"))!.folder);
    expect(spec.resume).toBeUndefined();
    // A new session gets the lead's prompt with the message and the live state.
    expect(rt.prompts[0]).toContain(CORE_PROMPT.slice(0, 60));
    expect(rt.prompts[0]).toContain("Build the login page");
    expect(rt.prompts[0]).toContain("[Live state. Not from the user.]");

    const evs = log();
    const types = evs.map((e) => e.type);
    expect(types).toEqual([
      "user_message", "context", "turn_started", "assistant_text", "tool_call", "tool_result", "tool_call", "tool_result", "assistant_text", "turn_ended",
    ]);
    const ctx = evs.find((e) => e.type === "context") as Extract<AgentLogEvent, { type: "context" }>;
    expect(Buffer.from(k.store.getBlob(ctx.vendor_input!)!).toString("utf8")).toBe(rt.prompts[0]);
    const startedEv = evs.find((e) => e.type === "turn_started") as Extract<AgentLogEvent, { type: "turn_started" }>;
    expect(startedEv).toMatchObject({ runtime: "claude-code", billing: "subscription", model: "default" });
    const calls = evs.filter((e) => e.type === "tool_call") as Extract<AgentLogEvent, { type: "tool_call" }>[];
    expect(calls.map((c) => c.tool)).toEqual(["Read", "oasis.start_worker"]);
    expect(calls[0]!.input).toEqual({ path: "/ws/app/README.md" });
    expect(evs.at(-1)).toMatchObject({ type: "turn_ended", tokens_in: 1200, tokens_out: 80, vendor_session: "vs-1" });
  });

  it("pauses on ask_user, then resumes the vendor session with the answer, across a restart", async () => {
    k = kit();
    let reply: { text: string; isError: boolean } | undefined;
    let second: { text: string; isError: boolean } | undefined;
    const rt = new FakeRuntime([
      async (c) => {
        c.emit({ kind: "session", id: "vs-9" });
        reply = await c.mcp.call("ask_user", { id: "ask-1", questions: [{ question: "Which database?", options: ["Postgres", "SQLite"] }] });
        second = await c.mcp.call("list_tasks", {});
        c.event({ type: "message", role: "assistant", text: "Waiting for your pick." });
        c.end();
      },
    ]);
    const { lead } = setup(rt);
    say("Set up storage");
    await lead.notify("ws1");
    await rt.done;
    await lead.whenIdle("ws1");

    expect(reply).toEqual({ text: PAUSED_TEXT, isError: false });
    expect(second?.isError).toBe(true); // no more Oasis calls once a question waits
    expect(log().map((e) => e.type)).toEqual(["user_message", "context", "turn_started", "tool_call", "turn_paused", "assistant_text", "turn_ended"]);
    expect(log().find((e) => e.type === "turn_paused")).toMatchObject({ waiting_for: "ask-1" });
    expect(k.store.get<Workspace>("workspaces", "ws1")?.pending_ask).toBe("ask-1");

    // A restart: a new lead and runtime on the same store. The answer arrives days later.
    await host!.close();
    host = undefined;
    const rt2 = new FakeRuntime([
      async (c) => {
        c.event({ type: "message", role: "assistant", text: "Postgres it is." });
        c.end();
      },
    ]);
    const { lead: lead2 } = setup(rt2);
    k.store.appendEvent("agent:ws1", { type: "user_answer", ask: "ask-1", answers: [{ question: "Which database?", text: "Postgres" }], source: "ios" });
    expect(await lead2.resume("ws1", "ask-1", { text: "Which database?: Postgres" })).toBe(true);
    await rt2.done;
    await lead2.whenIdle("ws1");

    expect(rt2.opens[0]!.resume).toBe("vs-9");
    expect(rt2.prompts[0]).not.toContain(CORE_PROMPT.slice(0, 60));
    expect(rt2.prompts[0]).toContain("[Result of ask_user ask-1]\nWhich database?: Postgres");
    expect(k.store.get<Workspace>("workspaces", "ws1")?.pending_ask).toBeNull();
    const last = log().slice(-4).map((e) => e.type);
    expect(last).toEqual(["context", "turn_started", "assistant_text", "turn_ended"]);
    expect(log().filter((e) => e.type === "turn_started").at(-1)).toMatchObject({ vendor_session: "vs-9" });
  });

  it("keeps the lead read-only: edits refused, allowlisted commands only", async () => {
    k = kit();
    const rt = new FakeRuntime([
      async (c) => {
        c.emit({ kind: "request", request: { id: "q1", kind: "edit", title: "/ws/app/a.ts", scopes: ["once"] } });
        c.emit({ kind: "request", request: { id: "q2", kind: "command", title: "git log --oneline -5", scopes: ["once"] } });
        c.emit({ kind: "request", request: { id: "q3", kind: "command", title: "rm -rf build", scopes: ["once"] } });
        c.emit({ kind: "request", request: { id: "q4", kind: "tool", title: "mcp__oasis__list_tasks", scopes: ["once"] } });
        c.emit({ kind: "request", request: { id: "q5", kind: "command", title: `echo "== app ==" && git -C ${k.repos.app} status && git -C ${k.repos.app} worktree list`, scopes: ["once"] } });
        c.emit({ kind: "request", request: { id: "q6", kind: "command", title: "git log | sh", scopes: ["once"] } });
        await new Promise((r) => setTimeout(r, 20));
        c.end(); // silent: the vendor heard only "denied"
      },
      async (c) => {
        c.event({ type: "message", role: "assistant", text: "Rm is not mine to run; I'll start a worker." });
        c.end();
      },
    ]);
    const { lead } = setup(rt);
    say("Look around");
    await lead.notify("ws1");
    await rt.done;
    await lead.whenIdle("ws1");
    await rt.done;
    await lead.whenIdle("ws1");
    const by = Object.fromEntries(rt.answers.map((a) => [a.request, a.answer.decision]));
    expect(by).toEqual({ q1: "deny", q2: "approve", q3: "deny", q4: "approve", q5: "approve", q6: "deny" });
    // The silent end gets one follow-up with the reasons, logged as the context input; the reply lands in the same turn.
    expect(rt.prompts).toHaveLength(2);
    expect(rt.prompts[1]).toMatch(/^\[Oasis\] Oasis refused these requests/);
    expect(rt.prompts[1]).toContain("`rm -rf build`: rm is not allowed");
    const evs = log();
    expect(evs.filter((e) => e.type === "turn_started")).toHaveLength(1);
    expect(evs.filter((e) => e.type === "turn_ended")).toHaveLength(1);
    expect(evs.some((e) => e.type === "assistant_text" && e.text.includes("start a worker"))).toBe(true);
    const ctx = evs.filter((e) => e.type === "context").at(-1) as Extract<AgentLogEvent, { type: "context" }>;
    expect(Buffer.from(k.store.getBlob(ctx.vendor_input!)!).toString("utf8")).toBe(rt.prompts[1]);
  });

  it("sends no follow-up when the vendor replied after a refusal", async () => {
    k = kit();
    const rt = new FakeRuntime([
      async (c) => {
        c.emit({ kind: "request", request: { id: "q1", kind: "command", title: "rm -rf build", scopes: ["once"] } });
        await new Promise((r) => setTimeout(r, 20));
        c.event({ type: "message", role: "assistant", text: "That needs a worker." });
        c.end();
      },
    ]);
    const { lead } = setup(rt);
    say("Clean up");
    await lead.notify("ws1");
    await rt.done;
    await lead.whenIdle("ws1");
    expect(rt.prompts).toHaveLength(1);
  });

  it("knows a vendor's call to the Oasis MCP server by its name", () => {
    const names = new Set(["ask_user", "start_worker"]);
    expect(isOasisCall("mcp__oasis__ask_user", "", names)).toBe(true);
    expect(isOasisCall("mcpToolCall", "oasis.start_worker", names)).toBe(true);
    expect(isOasisCall("Read", "/Users/me/oasis/start_worker", names)).toBe(false);
    expect(isOasisCall("Read", "/Users/me/oasis/README.md", names)).toBe(false);
  });
});
