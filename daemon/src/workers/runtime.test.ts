// Live runtimes against fakes (no vendor CLI, no model call): the Codex app-server (a replayed real session and a
// scripted fake), ACP agents (the fake agent), and the Claude Agent SDK (a fake `query()` replaying the recorded
// `claude -p` stream, which has the SDK's message shapes). Never spends Claude quota.

import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { describe, expect, it } from "vitest";
import type { PermissionMode, WorkerEvent } from "../contract/index.ts";
import type { WorkerStartSpec } from "../core/index.ts";
import { ACP_AGENTS, AcpRuntime } from "./acp.ts";
import { ClaudeSdkRuntime, type QueryFn, sdkPermissionMode } from "./claudeSdk.ts";
import { appServerSupported, CodexAppServerRuntime, codexPolicy } from "./codexAppServer.ts";
import { spawnRunner } from "./process.ts";
import { AUTO_DENIED, ChoiceAdapter, QUESTION_DENIED, RuntimeAdapter, type AgentRuntime, type RuntimeSink } from "./runtime.ts";
import type { WorkerRunAdapter } from "./types.ts";

const fakeAppServer = fileURLToPath(new URL("../testing/fakeAppServer.mjs", import.meta.url));
const fakeAcp = fileURLToPath(new URL("./fakeAcpAgent.mjs", import.meta.url));
const rec = (n: string) => fileURLToPath(new URL(`../testing/fixtures/recorded/${n}`, import.meta.url));

function setup(permission?: PermissionMode) {
  const dir = mkdtempSync(join(tmpdir(), "oasis-rt-"));
  const log = join(dir, "received.ndjson");
  const spec: WorkerStartSpec = { task: 1, cwd: dir, brief: "do the thing", env: {}, ...(permission ? { permission } : {}) };
  const received = (): { method?: string; id?: unknown; params?: Record<string, unknown>; result?: Record<string, unknown> }[] =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { dir, log, spec, received };
}

/** Collects a run's events; `on` sees each one as it comes (to answer a request mid-run). */
async function drain(a: WorkerRunAdapter, task = 1, on?: (e: WorkerEvent) => void | Promise<void>): Promise<WorkerEvent[]> {
  const out: WorkerEvent[] = [];
  for await (const e of a.events(task)) {
    out.push(e);
    await on?.(e);
  }
  return out;
}

const appServer = (dir: string, flags: string[]) =>
  new RuntimeAdapter(new CodexAppServerRuntime({ run: spawnRunner, bin: process.execPath, prefixArgs: [fakeAppServer, ...flags], sessionsDir: () => join(dir, "no-sessions") }), { rawDir: dir });

describe("codex app-server runtime", () => {
  it("replays a recorded session: the approval goes to the user, the answer back to Codex", async () => {
    const { dir, log, spec, received } = setup("approval-required");
    const a = appServer(dir, ["--replay", rec("codex-appserver-approval.ndjson"), "--log", log]);
    await a.start(spec);
    const evs = await drain(a, 1, async (e) => {
      if (e.type === "approval_request") await a.respond!(1, e.request, { decision: "approve", scope: "once" });
    });
    const req = evs.find((e) => e.type === "approval_request");
    expect(req).toMatchObject({ kind: "command", title: "touch hello.txt", scopes: ["once", "always"] });
    expect(evs.filter((e) => e.type === "tool_result")).toMatchObject([{ ok: true }]);
    expect(evs.find((e) => e.type === "message" && e.text === "done")).toBeTruthy();
    expect(await a.result(1)).toMatchObject({ finished: true, failed: false, stopped: false, blocked: [] });
    expect(a.sessionId(1)).toBe("00000000-0000-0000-0000-000000000001");
    const sent = received();
    expect(sent.find((m) => m.method === "thread/start")?.params).toMatchObject({ approvalPolicy: "untrusted", sandbox: "workspace-write" });
    expect(sent.find((m) => m.method === undefined && m.result)?.result).toEqual({ decision: "accept" });
    expect((await a.readLimits())[0]).toMatchObject({ provider: "codex", windows: [{ window: "30d", used: 0.12 }] });
    await a.stop(1);
  });

  it("auto mode never asks: the request is declined and reported as approval_needed at the end", async () => {
    const { dir, log, spec, received } = setup();
    const a = appServer(dir, ["--approve", "brew install jq", "--log", log]);
    await a.start(spec);
    const evs = await drain(a);
    expect(evs.some((e) => e.type === "approval_request")).toBe(false);
    expect(evs.find((e) => e.type === "approval_needed")).toMatchObject({ command: "brew install jq" });
    expect(received().find((m) => m.method === "thread/start")?.params).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
    expect(received().find((m) => m.result)?.result).toEqual({ decision: "decline" });
    expect((await a.result(1)).blocked[0]?.command).toBe("brew install jq");
    await a.stop(1);
  });

  it("full mode allows on its own and runs without the sandbox", async () => {
    const { dir, log, spec, received } = setup("full");
    const a = appServer(dir, ["--approve", "brew install jq", "--log", log]);
    await a.start(spec);
    const evs = await drain(a);
    expect(evs.find((e) => e.type === "approval_answer")).toMatchObject({ decision: "approve", source: "policy" });
    expect(received().find((m) => m.method === "thread/start")?.params).toMatchObject({ approvalPolicy: "never", sandbox: "danger-full-access" });
    expect(await a.result(1)).toMatchObject({ finished: true, blocked: [] });
    await a.stop(1);
  });

  it("allow for the session answers acceptForSession; deny answers decline", async () => {
    for (const [answer, decision] of [[{ decision: "approve", scope: "session" }, "acceptForSession"], [{ decision: "deny" }, "decline"]] as const) {
      const { dir, log, spec, received } = setup("approval-required");
      const a = appServer(dir, ["--approve", "make deploy", "--log", log]);
      await a.start(spec);
      await drain(a, 1, async (e) => {
        if (e.type === "approval_request") await a.respond!(1, e.request, answer);
      });
      expect(received().find((m) => m.result)?.result).toEqual({ decision });
      await a.stop(1);
    }
  });

  it("steers the running turn with the turn id it started", async () => {
    const { dir, log, spec, received } = setup();
    const a = appServer(dir, ["--hang", "--log", log]);
    await a.start(spec);
    const evs = await drain(a, 1, async (e) => {
      if (e.type === "message" && e.text.startsWith("working")) await a.steer!(1, "use pnpm instead");
    });
    expect(evs.map((e) => e.type === "message" && e.text)).toContain("steered: use pnpm instead");
    expect(received().find((m) => m.method === "turn/steer")?.params).toMatchObject({ threadId: "thread-0001", expectedTurnId: "turn-1" });
    expect(await a.result(1)).toMatchObject({ finished: true, stopped: false });
    await a.stop(1);
  });

  it("interrupt ends the turn as stopped, not failed, and the session takes the next message", async () => {
    const { dir, spec } = setup();
    const a = appServer(dir, ["--hang"]);
    await a.start(spec);
    await drain(a, 1, async (e) => {
      if (e.type === "message") await a.interrupt!(1);
    });
    expect(await a.result(1)).toMatchObject({ stopped: true, interrupted: true, failed: false });
    await a.send(1, "go on");
    await drain(a, 1, async (e) => {
      if (e.type === "message") await a.interrupt!(1);
    });
    expect(a.sessionId(1)).toBe("thread-0001");
    await a.stop(1);
  });

  it("a usage-limit failure is a rate_limit outcome", async () => {
    const { dir, spec } = setup();
    const a = appServer(dir, ["--fail", "You've hit your usage limit.", "--fail-info", "usageLimitExceeded"]);
    await a.start(spec);
    const evs = await drain(a);
    expect(evs.find((e) => e.type === "provider_error")).toMatchObject({ provider: "codex", code: "rate_limit" });
    expect(await a.result(1)).toMatchObject({ failed: true, failure: "rate_limit" });
    await a.stop(1);
  });

  it("detects app-server support from the CLI version", () => {
    expect(appServerSupported("codex-cli 0.147.0")).toBe(true);
    expect(appServerSupported("codex-cli 0.148.2")).toBe(true);
    expect(appServerSupported("codex-cli 0.146.9")).toBe(false);
    expect(appServerSupported("not a version")).toBe(false);
    expect(codexPolicy("auto-edits")).toEqual({ approvalPolicy: "untrusted", sandbox: "workspace-write" });
  });
});

const acp = (dir: string, agent: keyof typeof ACP_AGENTS, flags: string[]) =>
  new RuntimeAdapter(new AcpRuntime(ACP_AGENTS[agent], { run: spawnRunner, bin: process.execPath, prefixArgs: [fakeAcp, rec("agy-acp-hello.ndjson"), ...flags] }), { rawDir: dir });

describe("ACP runtime", () => {
  it("approval-required: the agent's mode is default and the user's allow picks allow_once", async () => {
    const { dir, log, spec, received } = setup("approval-required");
    const a = acp(dir, "antigravity", ["--permission", "brew install jq", "--log", log]);
    await a.start(spec);
    const evs = await drain(a, 1, async (e) => {
      if (e.type === "approval_request") await a.respond!(1, e.request, { decision: "approve", scope: "once" });
    });
    expect(evs.find((e) => e.type === "approval_request")).toMatchObject({ kind: "command", title: "brew install jq", scopes: ["once"] });
    expect(evs.find((e) => e.type === "message")).toMatchObject({ text: "outcome=allow" });
    // The recorded session starts in "default": no set_mode needed.
    expect(received().some((m) => m.method === "session/set_mode")).toBe(false);
    await a.stop(1);
  });

  it("auto-edits sets accept-edits; a denied command answers reject_once", async () => {
    const { dir, log, spec, received } = setup("auto-edits");
    const a = acp(dir, "antigravity", ["--permission", "rm -rf build", "--log", log]);
    await a.start(spec);
    const evs = await drain(a, 1, async (e) => {
      if (e.type === "approval_request") await a.respond!(1, e.request, { decision: "deny", note: "no" });
    });
    expect(evs.find((e) => e.type === "message")).toMatchObject({ text: "outcome=reject" });
    expect(received().find((m) => m.method === "session/set_mode")?.params).toMatchObject({ modeId: "accept-edits" });
    await a.stop(1);
  });

  it("interrupt sends session/cancel and the turn ends stopped", async () => {
    const { dir, log, spec, received } = setup();
    const a = acp(dir, "antigravity", ["--hang", "--log", log]);
    await a.start(spec);
    // ACP message chunks are buffered until the turn ends: interrupt on a timer.
    setTimeout(() => void a.interrupt!(1), 200);
    await drain(a);
    expect(await a.result(1)).toMatchObject({ stopped: true, interrupted: true, failed: false });
    expect(received().some((m) => m.method === "session/cancel")).toBe(true);
    await a.stop(1);
  });

  it("a resumed session ignores the history session/load replays", async () => {
    const { dir, log } = setup();
    const rt = new AcpRuntime(ACP_AGENTS.antigravity, { run: spawnRunner, bin: process.execPath, prefixArgs: [fakeAcp, rec("agy-acp-hello.ndjson"), "--replay", "--log", log] });
    const texts: string[] = [];
    let ended!: () => void;
    const done = new Promise<void>((r) => (ended = r));
    const s = rt.open({ cwd: dir, env: {}, permission: "approval-required", resume: "old-session" }, (e) => {
      if (e.kind === "event" && e.event.type === "message") texts.push(e.event.text ?? "");
      if (e.kind === "turn_end") ended();
    });
    await s.startTurn("hello");
    await done;
    expect(texts.join("")).not.toContain("OLD REPLY");
    expect(texts.length).toBeGreaterThan(0);
    await s.close();
  });

  it("Kimi runs from its table entry (args, no unknown mode)", async () => {
    const { dir, log, spec, received } = setup("auto");
    const a = acp(dir, "kimi", ["--log", log]);
    expect(a.provider).toBe("kimi");
    await a.start(spec);
    await drain(a);
    expect(await a.result(1)).toMatchObject({ finished: true, failed: false });
    // Kimi's mode ids are unknown, so none is sent.
    expect(received().some((m) => m.method === "session/set_mode")).toBe(false);
    expect(ACP_AGENTS.kimi.args("/w")).toEqual(["acp"]);
    expect(a.capabilities()).toMatchObject({ runtime: "acp", steer: false, interrupt: true, approvals: true });
    await a.stop(1);
  });
});

/** A fake SDK `query()`: each user message replays the recorded `claude -p` stream (one result per message). */
function fakeQuery(script: { lines: unknown[]; askTool?: { tool: string; input: Record<string, unknown> } }) {
  const seen: { options?: Options; inputs: string[]; interrupts: number; permission?: unknown } = { inputs: [], interrupts: 0 };
  const fn: QueryFn = ({ prompt, options }) => {
    seen.options = options;
    let stop = null as (() => void) | null;
    async function* gen() {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) {
        seen.inputs.push(String((msg.message as { content: unknown }).content));
        if (script.askTool && seen.inputs.length === 1) {
          const ac = new AbortController();
          seen.permission = await options.canUseTool!(script.askTool.tool, script.askTool.input, { signal: ac.signal, toolUseID: "toolu_1", suggestions: [{ type: "addRules", rules: [], behavior: "allow", destination: "session" }] } as never);
        }
        if (seen.inputs.length === 1 && script.lines.length === 0) {
          // hang until interrupted
          await new Promise<void>((r) => (stop = r));
          yield { type: "result", subtype: "error_during_execution", is_error: true, session_id: "s-1" };
          continue;
        }
        for (const l of script.lines) yield l;
      }
    }
    const it = gen();
    return Object.assign(it, {
      async interrupt() {
        seen.interrupts += 1;
        stop?.();
      },
      async setModel() {},
      close() {},
    });
  };
  return { fn, seen };
}

const claudeLines = () => readFileSync(rec("claude-hello.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

describe("claude agent sdk runtime", () => {
  it("keeps the -p launch's sandbox and project settings, maps the stream, and reports the session", async () => {
    const { dir, spec } = setup();
    const q = fakeQuery({ lines: claudeLines() });
    const a = new RuntimeAdapter(new ClaudeSdkRuntime({ query: q.fn, now: () => new Date("2026-11-21T18:00:00Z") }), { rawDir: dir });
    await a.start({ ...spec, env: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" }, model: "claude-sonnet-4-6", effort: "high" });
    const evs = await drain(a);
    expect(evs.map((e) => e.type)).toEqual(["tool_call", "tool_result", "message", "usage"]);
    expect(await a.result(1)).toMatchObject({ finished: true, failed: false });
    expect(a.sessionId(1)).toBe("00000000-0000-0000-0000-000000000001");
    const o = q.seen.options!;
    expect(o).toMatchObject({ cwd: dir, permissionMode: "auto", settingSources: ["user", "project", "local"], model: "claude-sonnet-4-6", effort: "high" });
    expect((o.settings as { sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean } }).sandbox).toMatchObject({ enabled: true, allowUnsandboxedCommands: false });
    expect(o.env?.CLAUDE_CONFIG_DIR).toBe("/Users/me/.claude-work");
    expect(o.allowDangerouslySkipPermissions).toBeUndefined();
    expect((await a.readLimits())[0]?.windows.map((w) => w.window)).toEqual(["5h", "weekly"]);
    await a.stop(1);
  });

  it("asks the user through canUseTool in approval-required mode; allow for the session keeps the session rule", async () => {
    const { dir, spec } = setup("approval-required");
    const q = fakeQuery({ lines: claudeLines(), askTool: { tool: "Bash", input: { command: "npm publish" } } });
    const a = new RuntimeAdapter(new ClaudeSdkRuntime({ query: q.fn }), { rawDir: dir });
    await a.start(spec);
    const evs = await drain(a, 1, async (e) => {
      if (e.type === "approval_request") await a.respond!(1, e.request, { decision: "approve", scope: "session" });
    });
    expect(evs.find((e) => e.type === "approval_request")).toMatchObject({ request: "toolu_1", kind: "command", title: "npm publish", scopes: ["once", "session"] });
    expect(q.seen.permission).toMatchObject({ behavior: "allow", updatedInput: { command: "npm publish" }, updatedPermissions: [{ destination: "session" }] });
    expect(q.seen.options?.permissionMode).toBe("default");
    await a.stop(1);
  });

  it("auto mode refuses what Claude still asks, and a question is always refused", async () => {
    for (const [tool, input, message] of [["Bash", { command: "sudo rm x" }, AUTO_DENIED], ["AskUserQuestion", { questions: [] }, QUESTION_DENIED]] as const) {
      const { dir, spec } = setup();
      const q = fakeQuery({ lines: claudeLines(), askTool: { tool, input } });
      const a = new RuntimeAdapter(new ClaudeSdkRuntime({ query: q.fn }), { rawDir: dir });
      await a.start(spec);
      await drain(a);
      expect(q.seen.permission).toEqual({ behavior: "deny", message });
      await a.stop(1);
    }
  });

  it("steer is one more user message; the turn ends after its own result", async () => {
    const { dir, spec } = setup();
    const lines = claudeLines();
    const q = fakeQuery({ lines });
    const a = new RuntimeAdapter(new ClaudeSdkRuntime({ query: q.fn }), { rawDir: dir });
    await a.start(spec);
    let steered = false;
    const evs = await drain(a, 1, async (e) => {
      if (!steered && e.type === "tool_call") {
        steered = true;
        await a.steer!(1, "also add a README");
      }
    });
    expect(q.seen.inputs).toEqual(["do the thing", "also add a README"]);
    expect(evs.filter((e) => e.type === "usage")).toHaveLength(2);
    expect(await a.result(1)).toMatchObject({ finished: true });
    await a.stop(1);
  });

  it("interrupt ends the turn as stopped and the session stays open", async () => {
    const { dir, spec } = setup();
    const q = fakeQuery({ lines: [] });
    const a = new RuntimeAdapter(new ClaudeSdkRuntime({ query: q.fn }), { rawDir: dir });
    await a.start(spec);
    setTimeout(() => void a.interrupt!(1), 20);
    const evs = await drain(a);
    expect(evs.some((e) => e.type === "error")).toBe(false);
    expect(await a.result(1)).toMatchObject({ stopped: true, interrupted: true, failed: false });
    expect(q.seen.interrupts).toBe(1);
    await a.stop(1);
  });

  it("maps our modes to the SDK's; full skips permissions and the sandbox", async () => {
    expect((["approval-required", "auto-edits", "auto", "full"] as const).map(sdkPermissionMode)).toEqual(["default", "acceptEdits", "auto", "bypassPermissions"]);
    const { dir, spec } = setup("full");
    const q = fakeQuery({ lines: claudeLines() });
    const a = new RuntimeAdapter(new ClaudeSdkRuntime({ query: q.fn }), { rawDir: dir });
    await a.start(spec);
    await drain(a);
    expect(q.seen.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
    expect(q.seen.options?.settings).toBeUndefined();
    await a.stop(1);
  });
});

describe("choice adapter", () => {
  it("keeps each task on the runtime it started with", async () => {
    const mk = (name: string): AgentRuntime => ({
      provider: "codex",
      capabilities: () => ({ resume: true, sandbox: true, reasoning_effort: false, model_choice: true, context_limit: true, config_dir: true, approvals: false, steer: false, interrupt: false, mcp: false, runtime: name }),
      readLimits: async () => [],
      open: (_s, sink: RuntimeSink) => ({
        async startTurn(text) {
          sink({ kind: "session", id: name });
          sink({ kind: "event", event: { type: "message", role: "assistant", text: `${name}: ${text}` } });
          sink({ kind: "turn_end", outcome: { finished: true, summary: text, blocked: [], failed: false } });
        },
        steer: async () => undefined, interrupt: async () => undefined, respond: async () => undefined, close: async () => undefined,
        sessionId: () => name, alive: () => true,
      }),
    });
    const dir = mkdtempSync(join(tmpdir(), "oasis-choice-"));
    const one = new RuntimeAdapter(mk("app-server"), { rawDir: dir });
    const two = new RuntimeAdapter(mk("exec"), { rawDir: dir });
    let useTwo = false;
    const c = new ChoiceAdapter("codex", () => (useTwo ? two : one));
    await c.start({ task: 1, cwd: dir, brief: "a", env: {} });
    await drain(c, 1);
    useTwo = true;
    expect(c.capabilities().runtime).toBe("exec");
    await c.send(1, "b");
    expect((await drain(c, 1)).map((e) => e.type === "message" && e.text)).toEqual(["app-server: b"]);
    await expect(c.steer(1, "x")).rejects.toThrow(/no running turn/);
  });
});
