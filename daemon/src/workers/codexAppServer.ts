// Codex through `codex app-server` (JSON-RPC over stdio, protocol v2), the default runtime for Codex workers when the
// installed CLI has it. `codex exec --json` (codex.ts) is the fallback. Recorded 2026-11-25 with CLI 0.147.0
// (`src/testing/fixtures/recorded/codex-appserver.ndjson`); the schema came from `codex app-server generate-ts`.
//
// Flow: `initialize` → `initialized` → `thread/start {cwd, approvalPolicy, sandbox}` (or `thread/resume {threadId}`)
// → `turn/start {threadId, input}` → notifications (`item/*`, `thread/tokenUsage/updated`,
// `account/rateLimits/updated`) → `turn/completed`. Mid-turn: `turn/steer {expectedTurnId}`, `turn/interrupt`.
// Approval requests arrive as server requests (`item/commandExecution/requestApproval`,
// `item/fileChange/requestApproval`, `item/permissions/requestApproval`) and wait for our answer.

import type { PermissionMode, PlanLimit, ToolKind, WorkerCapabilities, WorkerEvent } from "../contract/index.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { CODEX_APP_SERVER_CAPS } from "./capabilities.ts";
import { DEV_SANDBOX } from "./claude.ts";
import { createCodexLimitReader, unwrapShell } from "./codex.ts";
import { RpcClient } from "./jsonrpc.ts";
import { runToEnd, type ProcessRunner } from "./process.ts";
import {
  type AgentRuntime, type RuntimeRequest, type RuntimeSession, type RuntimeSink, type SessionAnswer, type SessionSpec,
  type TurnOptions, type TurnOutcome, failureCode,
} from "./runtime.ts";
import type { Blocked } from "./types.ts";
import { BLOCKED_TEXT, firstLine, packOutput, toolKind, type BlobWriter } from "./util.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** The oldest CLI whose app-server this runtime was built and recorded against. Older CLIs run on `codex exec`. */
export const MIN_APP_SERVER_VERSION = [0, 147, 0] as const;

/** `codex-cli 0.147.0` → true when it is at least `MIN_APP_SERVER_VERSION`. */
export function appServerSupported(versionText: string): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(versionText);
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  for (let i = 0; i < 3; i++) {
    if ((v[i] as number) !== (MIN_APP_SERVER_VERSION[i] as number)) return (v[i] as number) > (MIN_APP_SERVER_VERSION[i] as number);
  }
  return true;
}

/** Runs `codex --version` and decides. Any failure means no app-server. */
export async function detectAppServer(run: ProcessRunner, bin = "codex", cwd = process.cwd()): Promise<boolean> {
  try {
    const r = await runToEnd(run, { cmd: bin, args: ["--version"], cwd });
    return r.code === 0 && appServerSupported(r.output);
  } catch {
    return false;
  }
}

/**
 * Our modes as Codex thread settings. `auto`: workspace-write, and Codex asks only when a command needs to leave the
 * sandbox (the simulator and Xcode reach system services the sandbox blocks); the ask is an approval card in the app.
 */
export function codexPolicy(mode: PermissionMode): { approvalPolicy: string; sandbox: string } {
  if (mode === "full") return { approvalPolicy: "never", sandbox: "danger-full-access" };
  if (mode === "auto") return { approvalPolicy: "on-request", sandbox: "workspace-write" };
  return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
}

const WINDOW_LABELS: Record<number, string> = { 300: "5h", 10080: "weekly", 43200: "30d" };
const windowLabel = (m: number) => WINDOW_LABELS[m] ?? (m % 1440 === 0 ? `${m / 1440}d` : m % 60 === 0 ? `${m / 60}h` : `${m}m`);

/** `account/rateLimits/updated` → PlanLimit. */
export function appServerLimits(rateLimits: Json, readAt: Date): PlanLimit | null {
  const windows: PlanLimit["windows"] = [];
  for (const key of ["primary", "secondary"]) {
    const w = obj(rateLimits[key]);
    if (typeof w.usedPercent !== "number") continue;
    windows.push({
      window: windowLabel(num(w.windowDurationMins)),
      used: Math.min(1, Math.max(0, w.usedPercent / 100)),
      resets_at: new Date(num(w.resetsAt) * 1000).toISOString(),
    });
  }
  const plan = str(rateLimits.planType);
  const planName = plan ? plan.split(/[_\s-]+/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ") : "";
  return windows.length ? { provider: "codex", ...(planName ? { plan: planName } : {}), windows, read_at: readAt.toISOString() } : null;
}

/** Maps one turn's app-server notifications to worker events. */
export class AppServerMapper {
  private started = new Set<string>();
  private kinds = new Map<string, { kind: ToolKind; target: string }>();
  private candidates: Blocked[] = [];
  private tail: Blocked | null = null;
  private summary = "";
  private finished = false;
  private failed = false;
  private failure: string | undefined;
  private tokensIn = 0;
  private tokensOut = 0;
  private ended = false;

  constructor(private readonly opts: { putBlob?: BlobWriter } = {}) {}

  /** The files of a pending file-change item, for its approval card. */
  target(item: string): string | undefined {
    return this.kinds.get(item)?.target;
  }

  notify(method: string, p: Json): WorkerEvent[] {
    if (method === "item/started") return this.item(obj(p.item), false);
    if (method === "item/completed") return this.item(obj(p.item), true);
    if (method === "thread/tokenUsage/updated") {
      const last = obj(obj(p.tokenUsage).last);
      this.tokensIn += num(last.inputTokens);
      this.tokensOut += num(last.outputTokens) + num(last.reasoningOutputTokens);
      return [];
    }
    if (method === "error") {
      if (p.willRetry === true) return [];
      return this.fail(obj(p.error));
    }
    return [];
  }

  /** `turn/completed`'s turn. */
  complete(turn: Json): WorkerEvent[] {
    const status = str(turn.status);
    const out: WorkerEvent[] = [];
    if (status === "completed") this.finished = !this.failed;
    else if (status === "failed") out.push(...this.fail(obj(turn.error)));
    if (this.tokensIn > 0 || this.tokensOut > 0) out.push({ type: "usage", tokens_in: this.tokensIn, tokens_out: this.tokensOut });
    return out;
  }

  private fail(err: Json): WorkerEvent[] {
    if (this.failed) return [];
    const message = str(err.message) || "the turn failed";
    const info = typeof err.codexErrorInfo === "string" ? err.codexErrorInfo : "";
    const code = info === "usageLimitExceeded" ? "rate_limit" : info === "unauthorized" ? "auth" : failureCode(message);
    this.failed = true;
    this.failure = code;
    return [
      { type: "provider_error", provider: "codex", code, branch_saved: true },
      { type: "error", code, message: firstLine(message, 300) },
    ];
  }

  private item(it: Json, done: boolean): WorkerEvent[] {
    const id = str(it.id);
    const type = str(it.type);
    if (type === "userMessage" || type === "hookPrompt" || type === "plan") return [];
    if (type === "agentMessage") {
      if (!done) return [];
      const text = str(it.text);
      if (!text) return [];
      this.summary = text;
      // A refusal is text, not an item: the command never ran (as in `codex exec`).
      if (BLOCKED_TEXT.test(text) && /not permitted|refus|not allowed|blocked|policy/i.test(text)) {
        const b: Blocked = { command: /`([^`]+)`/.exec(text)?.[1] ?? firstLine(text, 200), reason: firstLine(text, 300), call: id };
        this.candidates.push(b);
        this.tail = b;
      } else this.tail = null;
      return [{ type: "message", role: "assistant", text }];
    }
    if (type === "reasoning") {
      if (!done) return [];
      const text = [...(Array.isArray(it.summary) ? it.summary : []), ...(Array.isArray(it.content) ? it.content : [])].map(str).join("\n").trim();
      return [{ type: "thinking", visibility: text ? "summary" : "hidden", ...(text ? { text } : {}) }];
    }
    const out: WorkerEvent[] = [];
    if (!this.started.has(id)) {
      this.started.add(id);
      const d = describe(it, type);
      this.kinds.set(id, { kind: d.kind, target: d.target });
      out.push({ type: "tool_call", kind: d.kind, target: d.target, vendor_tool: type, call: id });
    }
    if (!done) return out;
    const status = str(it.status);
    const target = this.kinds.get(id)?.target ?? "";
    let ok = status === "completed";
    let text = "";
    let summary: string;
    if (type === "commandExecution") {
      text = str(it.aggregatedOutput);
      const code = typeof it.exitCode === "number" ? it.exitCode : null;
      ok = status === "completed" && code === 0;
      summary = status === "declined" ? "declined" : `exit ${code ?? "?"}${text ? ` · ${firstLine(text, 100)}` : ""}`;
      if (!ok && status !== "declined" && BLOCKED_TEXT.test(text)) {
        const b: Blocked = { command: target, reason: firstLine(text, 300), call: id };
        this.candidates.push(b);
        this.tail = b;
      } else if (ok) this.tail = null;
    } else if (type === "fileChange") {
      summary = `${status || "done"}: ${target}`;
      if (ok) this.tail = null;
    } else if (type === "mcpToolCall") {
      text = JSON.stringify(it.error ?? it.result ?? {});
      summary = `${status || "done"}: ${target}`;
    } else {
      text = JSON.stringify(it);
      summary = `${status || "done"}: ${firstLine(target || type, 100)}`;
    }
    out.push({ type: "tool_result", ok, summary, ...packOutput(text, this.opts.putBlob), call: id });
    return out;
  }

  end(): WorkerEvent[] {
    if (this.ended || this.failed || !this.tail) {
      this.ended = true;
      return [];
    }
    this.ended = true;
    const t = this.tail;
    const tried = this.candidates.map((c) => c.command).filter((c) => c !== t.command);
    return [{ type: "approval_needed", call: t.call ?? "blocked", command: t.command, reason: t.reason, ...(tried.length ? { tried } : {}) }];
  }

  outcome(): TurnOutcome {
    const t = this.tail;
    return {
      finished: this.finished,
      summary: this.summary,
      blocked: t ? [{ ...t, tried: this.candidates.map((c) => c.command).filter((c) => c !== t.command) }] : [],
      failed: this.failed,
      ...(this.failure ? { failure: this.failure } : {}),
    };
  }
}

function describe(it: Json, type: string): { kind: ToolKind; target: string } {
  if (type === "commandExecution") return { kind: "bash", target: unwrapShell(str(it.command)) };
  if (type === "fileChange") {
    const paths = Array.isArray(it.changes) ? it.changes.map((c) => str(obj(c).path)).filter(Boolean) : [];
    return { kind: "edit", target: paths.join(", ") };
  }
  if (type === "webSearch") return { kind: "web", target: str(it.query) };
  if (type === "mcpToolCall") return { kind: toolKind(str(it.tool)), target: `${str(it.server)}.${str(it.tool)}` };
  if (type === "dynamicToolCall") return { kind: toolKind(str(it.tool)), target: str(it.tool) };
  return { kind: "other", target: str(it.text) || str(it.command) || type };
}

export interface CodexAppServerDeps {
  run: ProcessRunner;
  bin?: string;
  /** Test only: arguments before `app-server` (the fake server's script). */
  prefixArgs?: string[];
  putBlob?: BlobWriter;
  now?: () => Date;
  /** Rollout folder for limits read outside a session (`$CODEX_HOME/sessions`). */
  sessionsDir?: string | (() => string);
}

interface Waiting {
  method: string;
  params: Json;
  resolve(v: unknown): void;
  reject(e: Error): void;
}

export class CodexAppServerRuntime implements AgentRuntime {
  readonly provider = "codex" as const;
  private readonly limitReader: ReturnType<typeof createCodexLimitReader>;
  private lastLimits: PlanLimit[] = [];

  constructor(private readonly deps: CodexAppServerDeps) {
    this.limitReader = createCodexLimitReader({ sessionsDir: deps.sessionsDir, now: deps.now });
  }

  capabilities(): WorkerCapabilities {
    return CODEX_APP_SERVER_CAPS;
  }

  async readLimits(): Promise<PlanLimit[]> {
    const read = await this.limitReader.read().catch(() => []);
    return read.length ? read : this.lastLimits;
  }

  open(spec: SessionSpec, sink: RuntimeSink): RuntimeSession {
    const runtime = this;
    const now = () => (this.deps.now ?? (() => new Date()))();
    const config: string[] = [];
    if (spec.contextLimit) config.push("-c", `model_auto_compact_token_limit=${Math.round(spec.contextLimit)}`);
    for (const m of spec.mcpServers ?? []) {
      config.push("-c", `mcp_servers.${m.name}.command=${JSON.stringify(m.command)}`);
      if (m.args?.length) config.push("-c", `mcp_servers.${m.name}.args=${JSON.stringify(m.args)}`);
    }
    const proc = this.deps.run({
      cmd: this.deps.bin ?? "codex", args: [...(this.deps.prefixArgs ?? []), "app-server", ...config],
      cwd: spec.cwd, env: spec.env, stdin: "pipe",
    });
    let thread: string | undefined = spec.resume;
    let turn: string | undefined;
    let mapper: AppServerMapper | null = null;
    let interrupting = false;
    const waiting = new Map<string, Waiting>();

    const endTurn = (t: Json) => {
      const m = mapper;
      if (!m) return;
      mapper = null;
      turn = undefined;
      const wasInterrupt = interrupting || str(t.status) === "interrupted";
      interrupting = false;
      if (!wasInterrupt) for (const ev of m.complete(t)) sink({ kind: "event", event: ev });
      for (const ev of m.end()) sink({ kind: "event", event: ev });
      sink({ kind: "turn_end", outcome: m.outcome() });
    };

    const rpc = new RpcClient(proc, {
      raw: (dir, line) => spec.raw?.(JSON.stringify({ dir, msg: safeParse(line) })),
      onNotify(method, p) {
        if (method === "turn/completed") return endTurn(obj(p.turn));
        if (method === "turn/started") {
          turn = str(obj(p.turn).id) || turn;
          return;
        }
        if (method === "account/rateLimits/updated") {
          const l = appServerLimits(obj(p.rateLimits), now());
          if (l) {
            runtime.lastLimits = [l];
            sink({ kind: "limits", limits: [l] });
          }
          return;
        }
        if (mapper) for (const ev of mapper.notify(method, p)) sink({ kind: "event", event: ev });
      },
      onRequest(method, p, rpcId) {
        const id = String(rpcId);
        const req = toRequest(method, p, id, mapper);
        if (!req) return Promise.reject(new Error(`${method} is not supported by Oasis`));
        return new Promise((resolve, reject) => {
          waiting.set(id, { method, params: p, resolve, reject });
          sink({ kind: "request", request: req });
        });
      },
      onClose(error) {
        for (const w of waiting.values()) w.reject(new Error("closed"));
        waiting.clear();
        sink({ kind: "closed", ...(error ? { error } : {}) });
      },
    }, false);

    const policy = codexPolicy(spec.permission);
    const ready = (async () => {
      await rpc.call("initialize", { clientInfo: { name: "oasis", title: "Oasis", version: "0" }, capabilities: { experimentalApi: false, requestAttestation: false } });
      rpc.notify("initialized");
      const base = {
        cwd: spec.cwd, approvalPolicy: policy.approvalPolicy, sandbox: spec.readOnly ? "read-only" : policy.sandbox,
        ...(spec.model ? { model: spec.model } : {}),
        // Builds and tests need the network and Xcode's caches (daemon/workers.md, "Dev tools").
        ...(policy.sandbox === "workspace-write" && !spec.readOnly ? { config: {
          "sandbox_workspace_write.writable_roots": [...(spec.writableRoots ?? []), ...DEV_SANDBOX.writePaths.map((p) => join(homedir(), p))],
          "sandbox_workspace_write.network_access": true,
        } } : {}),
      };
      const r = thread ? await rpc.call("thread/resume", { threadId: thread, ...base }) : await rpc.call("thread/start", base);
      thread = str(obj(r.thread).id) || thread;
      if (thread) sink({ kind: "session", id: thread });
    })();
    ready.catch(() => undefined);

    const input = (text: string) => [{ type: "text", text, text_elements: [] }];

    return {
      async startTurn(text: string, opts?: TurnOptions) {
        await ready;
        if (!thread) throw new Error("codex app-server started no thread");
        mapper = new AppServerMapper({ ...(runtime.deps.putBlob ? { putBlob: runtime.deps.putBlob } : {}) });
        interrupting = false;
        try {
          const r = await rpc.call("turn/start", {
            threadId: thread, input: input(text),
            ...(opts?.model ? { model: opts.model } : {}), ...(opts?.effort ? { effort: opts.effort } : {}),
          });
          turn = str(obj(r.turn).id) || turn;
        } catch (e) {
          mapper = null;
          throw e;
        }
      },
      async steer(text: string) {
        if (!thread || !turn || !mapper) throw new Error("no turn is running");
        await rpc.call("turn/steer", { threadId: thread, input: input(text), expectedTurnId: turn });
      },
      async interrupt() {
        if (!thread || !turn || !mapper) return;
        interrupting = true;
        await rpc.call("turn/interrupt", { threadId: thread, turnId: turn });
      },
      async respond(request: string, answer: SessionAnswer) {
        const w = waiting.get(request);
        if (!w) throw new Error(`no request ${request} is waiting`);
        waiting.delete(request);
        const reply = toResponse(w, answer);
        if (reply instanceof Error) w.reject(reply);
        else w.resolve(reply);
      },
      async close() {
        rpc.kill();
      },
      sessionId: () => thread,
      alive: () => rpc.alive,
    };
  }
}

function safeParse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return line;
  }
}

/** A server request as a runtime request; null for ones Oasis refuses outright. */
function toRequest(method: string, p: Json, id: string, mapper: AppServerMapper | null): RuntimeRequest | null {
  const reason = str(p.reason) || undefined;
  if (method === "item/commandExecution/requestApproval") {
    // `availableDecisions` (CLI 0.147, recorded) says what this request takes; without it, the defaults.
    const offered = Array.isArray(p.availableDecisions) ? p.availableDecisions.map((d) => (typeof d === "string" ? d : Object.keys(obj(d))[0] ?? "")) : null;
    const session = offered ? offered.includes("acceptForSession") : true;
    const always = offered ? offered.includes("acceptWithExecpolicyAmendment") : Boolean(p.proposedExecpolicyAmendment);
    const scopes: RuntimeRequest["scopes"] = ["once", ...(session ? ["session" as const] : []), ...(always ? ["always" as const] : [])];
    return { id, kind: "command", title: unwrapShell(str(p.command)) || "a command", ...(reason ? { reason } : {}), scopes };
  }
  if (method === "item/fileChange/requestApproval") {
    const files = mapper?.target(str(p.itemId)) || str(p.grantRoot) || "file changes";
    return { id, kind: "edit", title: files, ...(reason ? { reason } : {}), scopes: ["once", "session"] };
  }
  if (method === "item/permissions/requestApproval") {
    return { id, kind: "permission", title: `More access: ${JSON.stringify(p.permissions ?? {}).slice(0, 200)}`, ...(reason ? { reason } : {}), scopes: ["once", "session"] };
  }
  if (method === "item/tool/requestUserInput") {
    const qs = (Array.isArray(p.questions) ? p.questions : []).map(obj).map((q) => ({
      id: str(q.id), question: str(q.question),
      ...(Array.isArray(q.options) ? { options: q.options.map((o) => str(obj(o).label) || str(o)) } : {}),
    }));
    return { id, kind: "question", title: qs[0]?.question || "A question", scopes: ["once"], questions: qs };
  }
  return null;
}

/** Our answer in the request's own shape, or an Error to refuse it. */
function toResponse(w: Waiting, a: SessionAnswer): unknown {
  const ok = a.decision === "approve";
  const scope = a.decision === "approve" ? a.scope : "once";
  switch (w.method) {
    case "item/commandExecution/requestApproval": {
      if (!ok) return { decision: "decline" };
      const amend = w.params.proposedExecpolicyAmendment;
      if (scope === "always" && amend) return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amend } } };
      return { decision: scope === "once" ? "accept" : "acceptForSession" };
    }
    case "item/fileChange/requestApproval":
      return { decision: ok ? (scope === "once" ? "accept" : "acceptForSession") : "decline" };
    case "item/permissions/requestApproval":
      return ok ? { permissions: w.params.permissions ?? {}, scope: scope === "once" ? "turn" : "session" } : new Error(a.decision === "deny" ? a.note || "denied" : "denied");
    case "item/tool/requestUserInput": {
      const answers: Record<string, { answers: string[] }> = {};
      if (a.decision === "answer") for (const [k, v] of Object.entries(a.answers)) answers[k] = { answers: [v] };
      else if (a.decision === "deny" && a.note) for (const q of Array.isArray(w.params.questions) ? w.params.questions : []) answers[str(obj(q).id)] = { answers: [a.note] };
      return { answers };
    }
    default:
      return new Error("unsupported");
  }
}
