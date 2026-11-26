// A general Agent Client Protocol driver (JSON-RPC lines on stdio), configured by a small table: one entry per agent
// CLI. Antigravity runs on it (recorded 2026-11-21, agy 1.5.14); Kimi CLI has an entry that is used
// only when its binary is on PATH.
//
// Flow: initialize, session/new {cwd, mcpServers} (or session/load after a restart), session/set_mode (the entry's
// mode for the task's permission mode, when the agent lists it), session/set_model (only when a model is chosen), then
// session/prompt per turn. `session/cancel` ends a turn. `session/request_permission` becomes a runtime request.
// ACP has no message into a running turn, so `steer` is not offered.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { skillsHome } from "../skills/skills.ts";
import type { PermissionMode, PlanLimit, ToolKind, WorkerCapabilities, WorkerEvent, WorkerProvider } from "../contract/index.ts";
import { acpCaps } from "./capabilities.ts";
import { commonGitDir } from "./claude.ts";
import { RpcClient } from "./jsonrpc.ts";
import type { ProcessRunner } from "./process.ts";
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

// ---- The table ----

export interface AcpAgent {
  provider: WorkerProvider;
  /** For messages: "Antigravity". */
  label: string;
  bin: string;
  /** Arguments that start the agent in ACP mode, for a session in `cwd`. */
  args(cwd: string): string[];
  /** The agent's mode id per permission mode. Used only when `session/new` lists it in `availableModes`. */
  modes: Partial<Record<PermissionMode, string>>;
  /** How it signs in, for `worker_clis.account`. */
  account: string;
  /** What to do on the Mac when it is signed out or missing. */
  authHint: string;
  /** How the status check lists models: run the CLI (`agy models`, `<id>\t<name>` lines), or read `session/new`. */
  models: { kind: "command"; args: string[] } | { kind: "session" };
  /** Runs commands in a sandbox that limits writes. */
  sandbox: boolean;
  /** Checked against the real CLI on this Mac (else the entry follows the vendor's docs only). */
  verified: boolean;
}

/** `--add-dir` for a linked worktree's git dir, which sits outside the cwd (Antigravity's sandbox needs it for git). */
export function agyAddDirs(worktree: string): string[] {
  const gitDir = commonGitDir(worktree);
  return gitDir && gitDir !== join(worktree, ".git") ? ["--add-dir", gitDir] : [];
}

/** `--add-dir` for the Oasis skills package (daemon/playbooks.md), so a sandboxed agent can read it. The brief forbids writes there. */
export function skillsAddDir(): string[] {
  const dir = skillsHome(process.env.OASIS_USER_HOME ?? homedir());
  try {
    return ["--add-dir", realpathSync(dir)];
  } catch {
    return [];
  }
}

export type AcpProvider = "antigravity" | "kimi";

export const ACP_AGENTS: Record<AcpProvider, AcpAgent> = {
  antigravity: {
    provider: "antigravity", label: "Antigravity", bin: "agy", args: (cwd: string) => ["acp", ...agyAddDirs(cwd), ...skillsAddDir()],
    // From `session/new`'s `availableModes` (recorded): default, accept-edits, auto, plan.
    modes: { "approval-required": "default", "auto-edits": "accept-edits", auto: "auto", full: "auto" },
    account: "Google account", authHint: "Run agy on the Mac and sign in",
    models: { kind: "command", args: ["models"] }, sandbox: true, verified: true,
  },
  kimi: {
    // `kimi acp` (Kimi CLI). Not installed on the build Mac: mode ids are not known, so the agent keeps its own mode.
    // T3 Code notes that Kimi answers a failed turn with `end_turn` and no error; Oasis does not read its session log yet.
    provider: "kimi", label: "Kimi", bin: "kimi", args: () => ["acp"], modes: {},
    account: "Kimi account", authHint: "Run kimi on the Mac and sign in (/login)",
    models: { kind: "session" }, sandbox: false, verified: false,
  },
};

// ---- Mapper ----

const ACP_KIND: Record<string, ToolKind> = {
  read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "bash", fetch: "web",
};

/** Antigravity's run_command output starts with "Created At …" and "Command exited with code N". */
export function agyResultSummary(text: string): string {
  if (!/^Created At:/.test(text)) return firstLine(text);
  const code = /Command exited with code (\d+)/.exec(text)?.[1];
  const i = text.indexOf("Command output:");
  const out = i >= 0 ? firstLine(text.slice(i + "Command output:".length)) : "";
  return [code !== undefined && code !== "0" ? `exit ${code}` : "", out].filter(Boolean).join(" · ");
}

export function describeAcpTool(u: Json): { kind: ToolKind; target: string; vendor: string } {
  const vendor = str(u.name) || str(u.title) || "tool";
  const args = obj(u.args ?? u.rawInput);
  const target = str(args.CommandLine) || str(args.Command) || str(args.command) || str(args.Path) || str(args.path) ||
    str(args.Url) || str(args.url) || str(args.Query) || str(args.query) || str(obj(Array.isArray(u.locations) ? u.locations[0] : {}).path) ||
    str(u.title);
  const kind = ACP_KIND[str(u.kind)] ?? toolKind(vendor);
  return { kind, target, vendor };
}

/** Maps one `session/prompt` turn of ACP updates to worker events. */
export class AcpMapper {
  private message = "";
  private thought = "";
  private calls = new Map<string, { kind: ToolKind; target: string }>();
  private candidates: Blocked[] = [];
  private tail: Blocked | null = null;
  private summary = "";
  private finished = false;
  private failed = false;
  private failure: string | undefined;
  private context = "";
  private ended = false;
  private readonly provider: WorkerProvider;
  private readonly label: string;

  constructor(private readonly opts: { putBlob?: BlobWriter; provider?: WorkerProvider; label?: string } = {}) {
    this.provider = opts.provider ?? "antigravity";
    this.label = opts.label ?? "Antigravity";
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

  private flush(): WorkerEvent[] {
    const out: WorkerEvent[] = [];
    if (this.thought) {
      out.push({ type: "thinking", visibility: "summary", text: this.thought.trim() });
      this.thought = "";
    }
    if (this.message) {
      this.summary = this.message;
      out.push({ type: "message", role: "assistant", text: this.message });
      this.message = "";
    }
    return out;
  }

  /** `params.update` of a `session/update` notification. */
  update(u: Json): WorkerEvent[] {
    const kind = str(u.sessionUpdate);
    if (kind === "agent_message_chunk") {
      const flushed = this.thought ? this.flush() : [];
      this.message += str(obj(u.content).text);
      return flushed;
    }
    if (kind === "agent_thought_chunk") {
      const flushed = this.message ? this.flush() : [];
      this.thought += str(obj(u.content).text);
      return flushed;
    }
    if (kind === "usage_update") {
      this.context = `context ${num(u.used)}/${num(u.size)}`;
      return [];
    }
    if (kind === "tool_call") return [...this.flush(), ...this.toolCall(u)];
    if (kind === "tool_call_update") return [...this.flush(), ...this.toolUpdate(u)];
    return [];
  }

  private toolCall(u: Json): WorkerEvent[] {
    const id = str(u.toolCallId);
    if (this.calls.has(id)) return this.toolUpdate(u);
    const d = describeAcpTool(u);
    this.calls.set(id, { kind: d.kind, target: d.target });
    const out: WorkerEvent[] = [{ type: "tool_call", kind: d.kind, target: d.target, vendor_tool: d.vendor, call: id }];
    if (["completed", "failed"].includes(str(u.status))) out.push(...this.toolUpdate(u));
    return out;
  }

  private toolUpdate(u: Json): WorkerEvent[] {
    const id = str(u.toolCallId);
    const status = str(u.status);
    if (status !== "completed" && status !== "failed") return [];
    let info = this.calls.get(id);
    const out: WorkerEvent[] = [];
    if (!info) {
      const d = describeAcpTool(u);
      info = { kind: d.kind, target: d.target };
      this.calls.set(id, info);
      out.push({ type: "tool_call", kind: d.kind, target: d.target, vendor_tool: d.vendor, call: id });
    }
    const text = contentText(u);
    // A blocked command still reports `completed`: the output carries the failure.
    const blocked = info.kind === "bash" && BLOCKED_TEXT.test(text);
    const ok = status === "completed" && !blocked;
    if (blocked) {
      const b: Blocked = { command: info.target, reason: firstLine(text, 300), call: id };
      this.candidates.push(b);
      this.tail = b;
    } else if (ok) this.tail = null;
    out.push({
      type: "tool_result", ok,
      summary: agyResultSummary(text) || (ok ? "ok" : "failed"),
      ...packOutput(text, this.opts.putBlob),
      call: id,
    });
    return out;
  }

  /** The `session/prompt` result. */
  finish(result: Json): WorkerEvent[] {
    const out = this.flush();
    const stop = str(result.stopReason);
    const u = obj(result.usage);
    if (stop === "end_turn") this.finished = true;
    else if (stop === "cancelled") this.finished = false;
    else {
      this.failed = true;
      this.failure = stop || "error";
      out.push({ type: "error", code: stop || "error", message: `${this.label} stopped: ${stop || "unknown reason"}` });
    }
    if (Object.keys(u).length > 0) {
      if (num(u.thoughtTokens) > 0) out.push({ type: "thinking", visibility: "hidden", tokens: num(u.thoughtTokens) });
      out.push({
        type: "usage",
        tokens_in: num(u.inputTokens) + num(u.cachedReadTokens),
        tokens_out: num(u.outputTokens),
        ...(this.context ? { limit_state: this.context } : {}),
      });
    }
    return out;
  }

  /** A JSON-RPC error on the prompt: login, limit, or anything else. */
  fail(message: string): WorkerEvent[] {
    const out = this.flush();
    const code = failureCode(message);
    this.failed = true;
    this.failure = code;
    out.push({ type: "provider_error", provider: this.provider, code, branch_saved: true });
    out.push({ type: "error", code, message: firstLine(message, 300) });
    return out;
  }

  end(): WorkerEvent[] {
    if (this.ended) return [];
    this.ended = true;
    const out = this.flush();
    if (this.failed || !this.tail) return out;
    const t = this.tail;
    const tried = this.candidates.map((c) => c.command).filter((c) => c !== t.command);
    out.push({
      type: "approval_needed", call: t.call ?? "blocked", command: t.command, reason: t.reason,
      ...(tried.length > 0 ? { tried } : {}),
    });
    return out;
  }
}

function contentText(u: Json): string {
  const parts: string[] = [];
  for (const c of Array.isArray(u.content) ? u.content : []) {
    const cc = obj(c);
    if (str(cc.type) === "content") parts.push(str(obj(cc.content).text));
    else if (str(cc.type) === "diff") parts.push(`diff ${str(cc.path)}`);
    else if (str(cc.text)) parts.push(str(cc.text));
  }
  const raw = obj(u.rawOutput);
  for (const k of ["Output", "output", "stdout", "stderr", "Error", "error"]) if (str(raw[k])) parts.push(str(raw[k]));
  return parts.join("\n").trim();
}

// ---- Runtime ----

export interface AcpDeps {
  run: ProcessRunner;
  /** Override the binary (tests pass `node` with `prefixArgs` for the fake agent). */
  bin?: string;
  prefixArgs?: string[];
  putBlob?: BlobWriter;
}

export class AcpRuntime implements AgentRuntime {
  readonly provider: WorkerProvider;

  constructor(readonly agent: AcpAgent, private readonly deps: AcpDeps, private readonly limits: () => Promise<PlanLimit[]> = async () => []) {
    this.provider = agent.provider;
  }

  capabilities(): WorkerCapabilities {
    return acpCaps({ sandbox: this.agent.sandbox, model_choice: true, config_dir: false });
  }

  readLimits(): Promise<PlanLimit[]> {
    return this.limits();
  }

  open(spec: SessionSpec, sink: RuntimeSink): RuntimeSession {
    const agent = this.agent;
    const deps = this.deps;
    const proc = deps.run({
      cmd: deps.bin ?? agent.bin, args: [...(deps.prefixArgs ?? []), ...agent.args(spec.cwd)], cwd: spec.cwd, env: spec.env, stdin: "pipe",
    });
    let session: string | undefined = spec.resume;
    let appliedModel: string | undefined;
    let mapper: AcpMapper | null = null;
    /** True while `session/load` replays the conversation: those updates are history, not this turn. */
    let replaying = false;
    const waiting = new Map<string, { options: Json[]; resolve(v: unknown): void }>();
    let nextRequest = 0;

    const rpc = new RpcClient(proc, {
      raw: (dir, line) => spec.raw?.(JSON.stringify({ dir, msg: safeParse(line) })),
      onNotify(method, p) {
        if (method === "session/update" && mapper && !replaying) for (const ev of mapper.update(obj(p.update))) sink({ kind: "event", event: ev });
      },
      onRequest(method, p) {
        if (method !== "session/request_permission") return Promise.reject(new Error(`${method} is not supported by Oasis`));
        const tc = obj(p.toolCall);
        const d = describeAcpTool(tc);
        const options = (Array.isArray(p.options) ? p.options : []).map(obj);
        const id = str(tc.toolCallId) || `perm-${++nextRequest}`;
        const kind: RuntimeRequest["kind"] = d.kind === "bash" ? "command" : d.kind === "edit" ? "edit" : "tool";
        const always = options.some((o) => str(o.kind) === "allow_always");
        return new Promise((resolve) => {
          waiting.set(id, { options, resolve });
          sink({
            kind: "request",
            request: { id, kind, title: d.target || str(tc.title) || d.vendor, reason: str(tc.title) || d.vendor, scopes: always ? ["once", "always"] : ["once"] },
          });
        });
      },
      onClose(error) {
        for (const w of waiting.values()) w.resolve({ outcome: { outcome: "cancelled" } });
        waiting.clear();
        sink({ kind: "closed", ...(error ? { error } : {}) });
      },
    });

    let ready: Promise<string> | undefined;
    const ensure = (): Promise<string> =>
      (ready ??= (async () => {
        await rpc.call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "oasis", version: "0" } });
        const mcpServers = (spec.mcpServers ?? []).map((m) => ({
          name: m.name, command: m.command, args: m.args ?? [], env: Object.entries(m.env ?? {}).map(([name, value]) => ({ name, value })),
        }));
        let modes: Json = {};
        if (session) {
          // `session/load` replays the whole conversation as updates before it answers: the log already has it.
          replaying = true;
          try {
            modes = obj((await rpc.call("session/load", { sessionId: session, cwd: spec.cwd, mcpServers })).modes);
          } finally {
            replaying = false;
          }
        } else {
          const r = await rpc.call("session/new", { cwd: spec.cwd, mcpServers });
          session = str(r.sessionId);
          modes = obj(r.modes);
        }
        sink({ kind: "session", id: session });
        const want = agent.modes[spec.permission];
        const listed = Array.isArray(modes.availableModes) ? modes.availableModes.map((m) => str(obj(m).id)) : [];
        if (want && (listed.length === 0 || listed.includes(want)) && str(modes.currentModeId) !== want) {
          await rpc.call("session/set_mode", { sessionId: session, modeId: want });
        }
        return session;
      })());

    return {
      async startTurn(text: string, opts?: TurnOptions) {
        // The mapper is in place before set-up: an agent may send updates while it sets the model.
        const m = new AcpMapper({ ...(deps.putBlob ? { putBlob: deps.putBlob } : {}), provider: agent.provider, label: agent.label });
        mapper = m;
        const sid = await ensure();
        // `session/set_model {sessionId, modelId}`; no model = the CLI's default.
        if (opts?.model && opts.model !== appliedModel) {
          await rpc.call("session/set_model", { sessionId: sid, modelId: opts.model });
          appliedModel = opts.model;
        }
        const end = (events: WorkerEvent[]) => {
          for (const ev of events) sink({ kind: "event", event: ev });
          for (const ev of m.end()) sink({ kind: "event", event: ev });
          if (mapper === m) mapper = null;
          sink({ kind: "turn_end", outcome: m.outcome() });
        };
        rpc.call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] }).then(
          (res) => end(m.finish(res)),
          (e: unknown) => end(rpc.alive ? m.fail(e instanceof Error ? e.message : String(e)) : []),
        );
      },
      async steer() {
        throw new Error(`${agent.label} cannot take a message during a turn`);
      },
      async interrupt() {
        if (session) rpc.notify("session/cancel", { sessionId: session });
      },
      async respond(request: string, answer: SessionAnswer) {
        const w = waiting.get(request);
        if (!w) throw new Error(`no request ${request} is waiting`);
        waiting.delete(request);
        const pick = (...kinds: string[]) => kinds.map((k) => w.options.find((o) => str(o.kind) === k)).find(Boolean);
        const opt = answer.decision === "approve"
          ? answer.scope === "once" ? pick("allow_once", "allow_always") : pick("allow_always", "allow_once")
          : pick("reject_once", "reject_always");
        w.resolve({ outcome: opt ? { outcome: "selected", optionId: str(opt.optionId) } : { outcome: "cancelled" } });
      },
      async close() {
        if (session && rpc.alive) rpc.notify("session/cancel", { sessionId: session });
        rpc.kill();
      },
      sessionId: () => session,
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

/** `session/new`'s `models.availableModels` as worker models (`{modelId, name}`). */
export function acpModels(newSessionResult: Json): { id: string; name: string }[] {
  const list = obj(newSessionResult.models).availableModels;
  return (Array.isArray(list) ? list : []).map(obj).map((m) => ({ id: str(m.modelId), name: str(m.name) || str(m.modelId) })).filter((m) => m.id);
}
