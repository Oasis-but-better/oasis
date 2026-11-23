// Antigravity adapter over ACP (`agy acp`, JSON-RPC lines on stdio; recorded 2026-11-21, agy 1.5.14).
// Flow: initialize, session/new {cwd}, session/set_mode {modeId:"auto"}, session/set_model {modelId} (only when a model is chosen), then session/prompt.
// A new message is another session/prompt on the same session; after a restart, session/load.
//
// Settled while building:
//  - No context-limit flag or setting exists (`agy --help`, `agy acp --help`): the daemon's limit is ignored here.
//  - `session/request_permission` is answered "reject once": the daemon's own Allow once flow replaces it.
//  - Quota: `agy -p "/usage" --output-format json` (parser below follows the shape in workers.md; not re-run).

import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlanLimit, ToolKind, WorkerEvent } from "../contract/index.ts";
import type { WorkerStartSpec } from "../core/index.ts";
import { Channel } from "./channel.ts";
import { commonGitDir } from "./claude.ts";
import { runToEnd, type Proc } from "./process.ts";
import type { AdapterDeps, Blocked, RunOutcome, WorkerRunAdapter } from "./types.ts";
import { AUTH_TEXT, BLOCKED_TEXT, LIMIT_TEXT, RawLog, firstLine, packOutput, toolKind, type BlobWriter } from "./util.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

const ACP_KIND: Record<string, ToolKind> = {
  read: "read", edit: "edit", delete: "edit", move: "edit", search: "search", execute: "bash", fetch: "web",
};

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

  constructor(private readonly opts: { putBlob?: BlobWriter } = {}) {}

  outcome(): Omit<RunOutcome, "stopped"> {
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

  private describe(u: Json): { kind: ToolKind; target: string; vendor: string } {
    const vendor = str(u.name) || str(u.title) || "tool";
    const args = obj(u.args ?? u.rawInput);
    const target = str(args.CommandLine) || str(args.Command) || str(args.command) || str(args.Path) || str(args.path) ||
      str(args.Url) || str(args.url) || str(args.Query) || str(args.query) || str(obj(Array.isArray(u.locations) ? u.locations[0] : {}).path) ||
      str(u.title);
    const kind = ACP_KIND[str(u.kind)] ?? toolKind(vendor);
    return { kind, target, vendor };
  }

  private toolCall(u: Json): WorkerEvent[] {
    const id = str(u.toolCallId);
    if (this.calls.has(id)) return this.toolUpdate(u);
    const d = this.describe(u);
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
      const d = this.describe(u);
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

  /** The agent asked permission; the adapter rejected it. Remember what for the approval card. */
  permission(params: Json): void {
    const tc = obj(params.toolCall);
    const d = this.describe(tc);
    const b: Blocked = { command: d.target, reason: `needs permission: ${str(tc.title) || d.vendor}`, call: str(tc.toolCallId) || undefined };
    this.candidates.push(b);
    this.tail = b;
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
      out.push({ type: "error", code: stop || "error", message: `Antigravity stopped: ${stop || "unknown reason"}` });
    }
    if (Object.keys(u).length > 0) {
      if (num(u.thoughtTokens) > 0) {
        // The reasoning text is a summary; its token count rides on its own row.
        out.push({ type: "thinking", visibility: "hidden", tokens: num(u.thoughtTokens) });
      }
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
    const code = AUTH_TEXT.test(message) ? "auth" : LIMIT_TEXT.test(message) ? "rate_limit" : "error";
    this.failed = true;
    this.failure = code;
    out.push({ type: "provider_error", provider: "antigravity", code, branch_saved: true });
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

// ---- Quota ----

/** `agy -p "/usage" --output-format json` → PlanLimit per group. */
export function parseAgyUsage(text: string, readAt: Date): PlanLimit[] {
  let doc: Json | null = null;
  try {
    doc = obj(JSON.parse(text));
  } catch {
    for (const line of text.split("\n").reverse()) {
      try {
        doc = obj(JSON.parse(line));
        if (doc.command) break;
      } catch {
        /* next */
      }
    }
  }
  const groups = obj(obj(doc?.command).data).groups;
  if (!Array.isArray(groups)) return [];
  const out: PlanLimit[] = [];
  for (const g of groups) {
    const gg = obj(g);
    const windows: PlanLimit["windows"] = [];
    for (const b of Array.isArray(gg.buckets) ? gg.buckets : []) {
      const bb = obj(b);
      if (typeof bb.remaining_fraction !== "number") continue;
      const reset = bb.reset_time;
      const iso = typeof reset === "number" ? new Date(reset * (reset < 1e12 ? 1000 : 1)).toISOString() : str(reset);
      windows.push({ window: str(bb.window) || str(bb.id), used: Math.min(1, Math.max(0, 1 - bb.remaining_fraction)), resets_at: iso });
    }
    if (windows.length > 0) out.push({ provider: "antigravity", group: str(gg.name) || str(gg.id) || undefined, windows, read_at: readAt.toISOString() });
  }
  return out;
}

// ---- Adapter ----

interface Pending {
  resolve(v: Json): void;
  reject(e: Error): void;
}

interface AgyRun {
  channel: Channel<WorkerEvent>;
  mapper: AcpMapper;
  raw: RawLog;
  done: Promise<RunOutcome>;
}

interface AgyTask {
  spec: WorkerStartSpec;
  proc?: Proc;
  nextId: number;
  pending: Map<number, Pending>;
  session?: string;
  ready?: Promise<void>;
  /** The model last set on the live ACP session (`undefined` = the CLI's own). */
  appliedModel?: string;
  alive: boolean;
  runs: number;
  stopped: boolean;
  run?: AgyRun;
  current?: AgyRun;
}

export class AntigravityAdapter implements WorkerRunAdapter {
  readonly provider = "antigravity" as const;
  private readonly tasks = new Map<number, AgyTask>();

  constructor(private readonly deps: AdapterDeps) {}

  private bin(): string {
    return this.deps.bin ?? "agy";
  }

  private need(task: number): AgyTask {
    const t = this.tasks.get(task);
    if (!t) throw new Error(`unknown worker task ${task}`);
    return t;
  }

  async start(spec: WorkerStartSpec): Promise<void> {
    const t: AgyTask = { spec, nextId: 0, pending: new Map(), alive: false, runs: 0, stopped: false };
    this.tasks.set(spec.task, t);
    this.prompt(t, spec.brief);
  }

  setModel(task: number, model: string | undefined): void {
    const t = this.tasks.get(task);
    if (!t) return;
    const { model: _old, ...rest } = t.spec;
    t.spec = model ? { ...rest, model } : rest;
  }

  async send(task: number, message: string): Promise<void> {
    const t = this.need(task);
    t.stopped = false;
    this.prompt(t, message);
  }

  async stop(task: number): Promise<void> {
    const t = this.tasks.get(task);
    if (!t) return;
    t.stopped = true;
    if (t.session && t.alive) this.notify(t, "session/cancel", { sessionId: t.session });
    t.proc?.kill();
  }

  events(task: number): AsyncIterable<WorkerEvent> {
    const r = this.need(task).run;
    if (!r) throw new Error(`task ${task} has no run`);
    return r.channel;
  }

  result(task: number): Promise<RunOutcome> {
    const r = this.need(task).run;
    if (!r) throw new Error(`task ${task} has no run`);
    return r.done;
  }

  rawLog(task: number): string | undefined {
    return this.tasks.get(task)?.run?.raw.path;
  }

  sessionId(task: number): string | undefined {
    return this.tasks.get(task)?.session;
  }

  async readLimits(): Promise<PlanLimit[]> {
    const now = (this.deps.clock ?? { now: () => new Date() }).now();
    try {
      const r = await runToEnd(this.deps.run, {
        cmd: this.bin(), args: [...(this.deps.prefixArgs ?? []), "-p", "/usage", "--output-format", "json"], cwd: tmpdir(),
      });
      return parseAgyUsage(r.output, now);
    } catch {
      return [];
    }
  }

  // -- plumbing --

  private write(t: AgyTask, msg: Json): void {
    t.proc?.write(JSON.stringify({ jsonrpc: "2.0", ...msg }));
  }

  private notify(t: AgyTask, method: string, params: Json): void {
    this.write(t, { method, params });
  }

  private call(t: AgyTask, method: string, params: Json): Promise<Json> {
    const id = ++t.nextId;
    return new Promise<Json>((resolve, reject) => {
      t.pending.set(id, { resolve, reject });
      this.write(t, { id, method, params });
    });
  }

  private spawn(t: AgyTask): void {
    const proc = this.deps.run({
      cmd: this.bin(), args: [...(this.deps.prefixArgs ?? []), "acp", ...agyAddDirs(t.spec.cwd)], cwd: t.spec.cwd, env: t.spec.env, stdin: "pipe",
    });
    t.proc = proc;
    t.alive = true;
    void (async () => {
      for await (const line of proc.lines) this.onLine(t, line);
      t.alive = false;
      const err = proc.stderr().trim();
      for (const p of t.pending.values()) p.reject(new Error(err ? `agy exited: ${firstLine(err, 200)}` : "agy exited"));
      t.pending.clear();
    })();
  }

  private onLine(t: AgyTask, line: string): void {
    t.current?.raw.line(line);
    let m: Json;
    try {
      m = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const p = t.pending.get(num(m.id));
      if (!p) return;
      t.pending.delete(num(m.id));
      if (m.error) p.reject(new Error(str(obj(m.error).message) || JSON.stringify(m.error)));
      else p.resolve(obj(m.result));
      return;
    }
    const method = str(m.method);
    const params = obj(m.params);
    const run = t.current;
    if (method === "session/update" && run) {
      for (const ev of run.mapper.update(obj(params.update))) run.channel.push(ev);
    } else if (method === "session/request_permission") {
      run?.mapper.permission(params);
      const reject = (Array.isArray(params.options) ? params.options : []).map(obj).find((o) => /reject|deny/.test(str(o.kind) + str(o.optionId)));
      this.write(t, {
        id: m.id,
        result: { outcome: reject ? { outcome: "selected", optionId: str(reject.optionId) } : { outcome: "cancelled" } },
      });
    }
  }

  private async ensureSession(t: AgyTask): Promise<string> {
    if (t.alive && t.session) {
      await this.applyModel(t, t.session);
      return t.session;
    }
    this.spawn(t);
    t.appliedModel = undefined;
    await this.call(t, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "oasis", version: "0" } });
    const cwd = t.spec.cwd;
    if (t.session) await this.call(t, "session/load", { sessionId: t.session, cwd, mcpServers: [] });
    else t.session = str((await this.call(t, "session/new", { cwd, mcpServers: [] })).sessionId);
    await this.call(t, "session/set_mode", { sessionId: t.session, modeId: "auto" });
    await this.applyModel(t, t.session);
    return t.session;
  }

  /** The model is an ACP `session/set_model {sessionId, modelId}` (ids from `session/new`'s `models.availableModels`, as `agy models` lists). No model set = the CLI's default. */
  private async applyModel(t: AgyTask, sessionId: string): Promise<void> {
    const want = t.spec.model;
    if (want === t.appliedModel || !want) return;
    await this.call(t, "session/set_model", { sessionId, modelId: want });
    t.appliedModel = want;
  }

  private prompt(t: AgyTask, text: string): void {
    t.runs += 1;
    const channel = new Channel<WorkerEvent>();
    const mapper = new AcpMapper({ putBlob: this.deps.putBlob });
    const raw = new RawLog(join(this.deps.rawDir, `task-${t.spec.task}-antigravity-run${t.runs}.ndjson`), this.deps.secrets);
    const run: AgyRun = { channel, mapper, raw, done: Promise.resolve(undefined as never) };
    t.run = run;
    t.current = run;
    run.done = (async (): Promise<RunOutcome> => {
      try {
        const sid = await this.ensureSession(t);
        const res = await this.call(t, "session/prompt", { sessionId: sid, prompt: [{ type: "text", text }] });
        for (const ev of mapper.finish(res)) channel.push(ev);
      } catch (e) {
        if (!t.stopped) for (const ev of mapper.fail(e instanceof Error ? e.message : String(e))) channel.push(ev);
      }
      for (const ev of mapper.end()) channel.push(ev);
      channel.close();
      return { ...mapper.outcome(), stopped: t.stopped };
    })();
  }
}

/**
 * A linked worktree keeps its git data in the main repo's `.git`, outside the cwd. Antigravity's sandbox
 * then fails every git command ("not a git repository"). `--add-dir` puts that dir in the workspace.
 */
export function agyAddDirs(worktree: string): string[] {
  const gitDir = commonGitDir(worktree);
  return gitDir && gitDir !== join(worktree, ".git") ? ["--add-dir", gitDir] : [];
}

/**
 * Antigravity's run_command output starts with "Created At / Completed At / Command exited with code N"
 * and a sandbox note before "Command output:". The summary shows the exit code and the first output line.
 */
export function agyResultSummary(text: string): string {
  if (!/^Created At:/.test(text)) return firstLine(text);
  const code = /Command exited with code (\d+)/.exec(text)?.[1];
  const i = text.indexOf("Command output:");
  const out = i >= 0 ? firstLine(text.slice(i + "Command output:".length)) : "";
  return [code !== undefined && code !== "0" ? `exit ${code}` : "", out].filter(Boolean).join(" · ");
}
