// The lead agent loop (daemon/agent-loop.md). One LeadAgent per daemon; one session `agent:<workspace>` each.
//
// The session log is the only memory. Before every request `transformContext` appends a `context` event and
// rebuilds the whole model input from the log (request.ts), so the loop's own in-memory transcript never matters
// and a crash loses nothing. pi-agent-core runs the tool-call loop and its hooks; we write events from its events.

import {
  runAgentLoopContinue,
  type AgentContext, type AgentLoopConfig, type AgentMessage, type AgentTool, type StreamFn, type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  normalizeContext, toToolDeclaration,
  type Api, type AssistantMessage, type Message, type Model, type Tool, type UserMessage,
} from "@earendil-works/pi-ai";
import type {
  AgentLogEvent, Billing, ContextEvent, LogEvent, Plan, PlanLimit, PullRequest, Pushback, SessionId, Settings, Task, Workspace,
} from "../contract/index.ts";
import type { Bus, Clock, LeadTool } from "../core/index.ts";
import type { Store } from "../store/index.ts";
import {
  COMPACTION_PROMPT, DECISION_PROMPT, MIN_PRUNE_SAVING, compactSettings, contextLimit, idleMinutes, lastRequestAt, overSizeLimit, shouldPrune,
  IDLE_MS, IDLE_MIN_CONTEXT, type CompactSettings,
} from "./compaction.ts";
import { promptSnapshot, systemPrompt } from "./prompt.ts";
import { failureCode, parseResetsAt } from "./errors.ts";
import { usageRecord, type UsageRecord } from "./pricing.ts";
import type { Recorder } from "./recorder.ts";
import { buildRequest, INTERRUPTED_TEXT, LIMIT_NOTE, type BuildOptions, type BuiltRequest, type ContextBody, type TurnLimits } from "./request.ts";
import { withRetry, type RetryOptions } from "./retry.ts";
import { attachmentsDir, loadAttachment } from "./attachments.ts";
import { estimateMessagesTokens } from "./tokens.ts";
import { buildView, isPrunableResult, keptTailStart, summaryCut } from "./view.ts";

export interface LeadDeps {
  store: Store;
  clock: Clock;
  model: Model<Api>;
  /** Provider stream. Wrapped with retries here. In tests: the fake provider. */
  streamFn: StreamFn;
  /** Tool registry (stream D). A `needsUser` tool pauses the turn. */
  tools: LeadTool[];
  bus?: Bus;
  /** Default "api". */
  billing?: Billing;
  /** Read at the start of each turn; wins over `billing`. A sign-in can change between turns. */
  getBilling?: () => Promise<Billing>;
  /** Default "high" for reasoning models, else off. */
  thinking?: ThinkingLevel;
  /** Provider key lookup. Keys come from the Keychain through stream A, never from here. */
  getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;
  retry?: RetryOptions;
  /** Pushback level. Default: `settings` entity "global", else balanced. */
  pushback?: () => Pushback;
  /** Per-workspace context limit in tokens. Default: the `context_limit` field of the workspace entity, else the model window. */
  contextLimit?: (workspace: string) => number | undefined;
  maxToolCalls?: number;
  maxTurnMs?: number;
  idleMs?: number;
  minIdleTokens?: number;
  /** Compaction settings. Default: the `settings` entity "global" (`compact_*`), else the defaults. */
  compact?: () => CompactSettings;
  /** Resolves a `provider/model` (setting `compact_model`) to a model and its stream. Undefined: use the lead's own. */
  summaryModel?: (spec: string) => { model: Model<Api>; streamFn: StreamFn } | undefined;
  /** Polled after each turn. */
  balance?: { poll(): Promise<unknown> };
  recorder?: Recorder;
  /**
   * The model to switch to at a usage limit instead of waiting (setting `lead_fallback_model`), read when the limit
   * hits. Undefined: wait for the reset. `spec` is the `provider/model` logged on the `error` event.
   */
  fallback?: () => { spec: string; model: Model<Api>; streamFn: StreamFn } | undefined;
  /** When the lead's own plan limit resets, if the provider reports windows (the lead's own row in the LimitBook). Asked with the lead's billing: an API key has no plan windows. */
  limitResetAt?: (billing: Billing) => string | undefined;
  /** Timer for resuming at a limit reset. Default `setTimeout` (unref'd). Tests pass their own. */
  setTimer?: (fn: () => void, ms: number) => void;
}

/** A limit-stopped turn whose error names when it runs again (`resume_at`), and the fallback model it switched to. */
export interface LimitPark {
  seq: number;
  resumeAt: number;
  fallback?: string;
}

export const MAX_TOOL_CALLS = 40;
/** An API-key limit error that names no reset: the lead tries again after this. */
export const API_LIMIT_WAIT_MS = 5 * 60_000;
/** The longest delay `setTimeout` keeps (about 24.8 days). */
const MAX_TIMER_MS = 2_147_483_000;
export const MAX_TURN_MS = 10 * 60 * 1000;

/** Tool-call ids the model sees: providers reject dots in function names. */
export const wireName = (logName: string): string => logName.replace(/\./g, "_");

/** User actions that wake the agent by themselves. Others reach it with the next request. */
const WAKE_ACTIONS = new Set(["merge_pr", "close_pr"]);

/** Pausing tools the app draws from `workspace.pending_ask`. */
const CARD_TOOLS = new Set(["oasis.ask_user", "oasis.request_approval", "oasis.propose_memory", "oasis.env_propose", "oasis.env_request"]);

const PENDING_BY_TOOL: Record<string, keyof ContextEvent["pending"]> = {
  "oasis.ask_user": "asks",
  "oasis.request_approval": "approvals",
  "oasis.propose_memory": "memory",
  // Environment cards are open asks for the app's pending list.
  "oasis.env_propose": "asks",
  "oasis.env_request": "asks",
};

const PREVIEW_CHARS = 300;
/** How much of a tool's output the `tool_result` event carries for the app (the model gets all of it). */
const OUTPUT_CHARS = 1200;

/** The output's head for the app, or nothing when the preview already is the output. */
function outputHead(full: string, preview: string): { output?: string } {
  const t = full.trim();
  if (!t || t === preview.trim()) return {};
  return { output: t.length > OUTPUT_CHARS ? `${t.slice(0, OUTPUT_CHARS)}…` : t };
}

type ToolCallEv = Extract<AgentLogEvent, { type: "tool_call" }>;

export interface OpenPause {
  call: string;
  tool: string;
  /** The tool's own id (ask, plan, approval or memory id), else the call id. */
  id: string;
}

type Job = () => Promise<void>;

export interface TurnState {
  tokensIn: number;
  tokensOut: number;
  cost: number;
  priced: boolean;
  paused: boolean;
  limitFinal: boolean;
  requests: number;
  failed?: string;
  args: Map<string, unknown>;
  /** Seq of this turn's `turn_started` line: ids the turn's `delta` frames. */
  turn: number;
  /** Clock time when the current request was sent: DeepSeek bills by request start. */
  reqStart?: Date;
  /** A size compaction failed this turn: do not try again before every request. */
  compactFailed?: boolean;
  /** The model this turn runs on (the lead's, or the fallback during a limit). */
  model?: Model<Api>;
}

const textOf = (content: readonly { type: string; text?: string }[]): string => content.map((c) => c.text ?? "").join("");

export class LeadAgent {
  readonly limits: TurnLimits;
  protected readonly tools = new Map<string, LeadTool>();
  private readonly byWire = new Map<string, LeadTool>();
  private readonly decls: Tool[];
  private readonly streamFn: StreamFn;
  protected billing: Billing;
  private readonly running = new Map<SessionId, Promise<void>>();
  private readonly queues = new Map<SessionId, Job[]>();
  /** Workspaces with a limit timer armed, by the `error` seq it resumes. */
  private readonly armed = new Map<string, number>();
  /** The resolved fallback, by spec: one retry wrapper each. */
  private fallbackCache?: { spec: string; model: Model<Api>; streamFn: StreamFn };

  constructor(protected readonly d: LeadDeps) {
    for (const t of d.tools) {
      this.tools.set(t.name, t);
      this.byWire.set(wireName(t.name), t);
    }
    this.decls = d.tools.map((t) => toToolDeclaration({ name: wireName(t.name), description: t.description, parameters: t.schema }));
    this.streamFn = withRetry(d.streamFn, d.retry);
    this.billing = d.billing ?? "api";
    this.limits = { maxToolCalls: d.maxToolCalls ?? MAX_TOOL_CALLS, maxTurnMs: d.maxTurnMs ?? MAX_TURN_MS };
  }

  // ---- Public API ----

  /** Session id of a workspace's lead. */
  session(workspace: string): SessionId {
    return `agent:${workspace}`;
  }

  /**
   * A trigger event (`user_message`, `worker_report`, ...) was appended to the log: start a turn, or let the
   * running one pick it up (steer / follow-up). Resolves when the session has no more work.
   */
  notify(workspace: string): Promise<void> {
    return this.drain(workspace);
  }

  /** Resolves when the workspace has no running turn or compaction. */
  async whenIdle(workspace: string): Promise<void> {
    while (this.running.has(this.session(workspace))) await this.running.get(this.session(workspace));
  }

  /**
   * The user answered a pausing tool call (ask, plan, approval, memory). The command handler has logged the
   * `user_answer` / `user_action`; this logs the tool result and, once no call is open, starts a new turn.
   * `ask` is the tool's id (`waiting_for`) or the call id. Returns false when no such call is open.
   */
  async resume(workspace: string, ask: string, result: { text: string; ok?: boolean }): Promise<boolean> {
    const session = this.session(workspace);
    const open = this.openPauses(this.events(session)).find((p) => p.id === ask || p.call === ask);
    if (!open) return false;
    this.appendResult(session, open.call, result.ok ?? true, result.text);
    if (this.openPauses(this.events(session)).length === 0) await this.enqueue(workspace, () => this.runTurn(workspace));
    return true;
  }

  /**
   * The user answered a worker's approval. The card may carry the lead's own id or the worker's call id,
   * so this closes the open `request_approval` pause for that task, whichever id was sent.
   */
  async resumeApproval(workspace: string, task: number, result: { text: string; ok?: boolean }): Promise<boolean> {
    const session = this.session(workspace);
    const evs = this.events(session);
    const calls = new Map(evs.flatMap((e) => (e.type === "tool_call" ? [[e.call, e] as const] : [])));
    const open = this.openPauses(evs).find((p) => p.tool === "oasis.request_approval" && Number(calls.get(p.call)?.input.task) === task);
    if (!open) return false;
    return this.resume(workspace, open.id, result);
  }

  /** Retry after a stopped turn (the `error` event's Retry button). */
  retry(workspace: string): Promise<void> {
    return this.enqueue(workspace, () => this.runTurn(workspace));
  }

  /** By hand (`session.compact`). Throws when the summary call fails. Returns undefined when there is nothing to compact. */
  compact(workspace: string): Promise<Extract<AgentLogEvent, { type: "compacted" }> | undefined> {
    return this.enqueue(workspace, () => this.compactManual(workspace));
  }

  /** One pass of the idle rule over every agent session. Call about once a minute. */
  async idleSweep(): Promise<number> {
    // Only the timer mode compacts while idle; `on_return` waits for the next message, `never` does not.
    if ((this.compactCfg().idleMode ?? "before_cache_expiry") !== "before_cache_expiry") return 0;
    let n = 0;
    const jobs: Promise<unknown>[] = [];
    for (const s of this.d.store.listSessions()) {
      if (!s.startsWith("agent:") || this.running.has(s)) continue;
      const ws = s.slice("agent:".length);
      if (this.idleDue(ws) === undefined) continue;
      n++;
      jobs.push(this.enqueue(ws, () => this.compactIdle(ws)));
    }
    await Promise.all(jobs);
    return n;
  }

  startIdleTimer(everyMs = 60_000): () => void {
    const t = setInterval(() => void this.idleSweep(), everyMs);
    t.unref();
    return () => clearInterval(t);
  }

  /**
   * Crash recovery, on daemon start. A turn left open (no `turn_ended`) is closed: calls with no result get an
   * "interrupted" result, then `turn_ended` marked `interrupted`. A paused turn stays paused. With `resume`, a session
   * that was cut off mid-work, whose paused turn was answered but never resumed, or that has an unanswered trigger, starts a new turn. `only` limits it to one workspace (each lead serves its own). Returns the sessions it touched.
   */
  async recover(opts: { resume?: boolean; only?: string } = {}): Promise<SessionId[]> {
    const touched: SessionId[] = [];
    const starts: string[] = [];
    for (const s of this.d.store.listSessions()) {
      if (!s.startsWith("agent:")) continue;
      const ws = s.slice("agent:".length);
      if (opts.only !== undefined && ws !== opts.only) continue;
      this.syncPendingAsk(s);
      const evs = this.events(s);
      let start = -1;
      for (let i = evs.length - 1; i >= 0; i--) {
        if (evs[i]!.type === "turn_started") {
          start = i;
          break;
        }
      }
      let cut = false;
      if (start >= 0 && !evs.slice(start + 1).some((e) => e.type === "turn_ended")) {
        const interrupted = this.closeOpenTurn(s, evs, start);
        cut = interrupted && this.openPauses(this.events(s)).length === 0;
        touched.push(s);
      }
      // A turn stopped at a usage limit resumes at its reset; until then nothing else starts it.
      const park = this.parkedOn(this.events(s));
      if (park && opts.resume) {
        if (park.resumeAt <= this.d.clock.now().getTime()) starts.push(ws);
        else this.armResume(ws, park);
        continue;
      }
      // `cut`: work was cut off. `answeredResume`: the answer's result was logged but the next turn never started.
      if (opts.resume && (cut || this.answeredResume(this.events(s)) || this.wantsTurn(ws))) starts.push(ws);
    }
    await Promise.all(starts.map((ws) => this.enqueue(ws, () => this.runTurn(ws))));
    return touched;
  }

  // ---- Queue: one worker per session; turns and compactions never overlap ----

  protected enqueue<T>(workspace: string, fn: () => Promise<T>): Promise<T> {
    const s = this.session(workspace);
    return new Promise<T>((resolve, reject) => {
      const q = this.queues.get(s) ?? [];
      this.queues.set(s, q);
      q.push(async () => {
        try {
          resolve(await fn());
        } catch (e) {
          reject(e);
        }
      });
      void this.drain(workspace);
    });
  }

  private drain(workspace: string): Promise<void> {
    const s = this.session(workspace);
    const have = this.running.get(s);
    if (have) return have;
    const p = (async () => {
      await Promise.resolve(); // lets `running.set` below happen first
      try {
        for (;;) {
          const job = this.queues.get(s)?.shift() ?? (this.wantsTurn(workspace) ? () => this.runTurn(workspace) : undefined);
          if (!job) return;
          await job();
        }
      } finally {
        this.running.delete(s);
      }
    })();
    this.running.set(s, p);
    return p;
  }

  /** A paused turn ended, every pause got its result, and no turn started after: the crash hit between the two. */
  private answeredResume(evs: AgentLogEvent[]): boolean {
    let end = -1;
    for (let i = evs.length - 1; i >= 0; i--) {
      if (evs[i]!.type === "turn_ended") {
        end = i;
        break;
      }
    }
    if (end < 0) return false;
    const after = evs.slice(end + 1);
    if (after.some((e) => e.type === "turn_started") || !after.some((e) => e.type === "tool_result")) return false;
    return this.openPauses(evs).length === 0;
  }

  // ---- Log helpers ----

  protected append(session: SessionId, body: Parameters<Store["appendEvent"]>[1]): LogEvent {
    const e = this.d.store.appendEvent(session, body);
    this.d.bus?.emit("event", e);
    this.d.recorder?.event(e);
    if (body.type === "turn_paused" || body.type === "tool_result") this.syncPendingAsk(session);
    return e;
  }

  /** Keeps `workspace.pending_ask` on the first open pause, so the app shows the card (or clears it once answered). */
  private syncPendingAsk(session: SessionId): void {
    const id = session.slice("agent:".length);
    const ws = this.d.store.get<Workspace>("workspaces", id);
    if (!ws) return;
    // Plans show as their own card; an id the lead reuses for a plan must not bring back an answered question.
    const next = this.openPauses(this.events(session)).find((p) => CARD_TOOLS.has(p.tool))?.id ?? null;
    if ((ws.pending_ask ?? null) === next) return;
    const value = { ...ws, pending_ask: next };
    this.d.store.upsert("workspaces", id, value, id);
    this.d.bus?.emit("state", { entity: "workspace", id, value });
  }

  protected events(session: SessionId): AgentLogEvent[] {
    return this.d.store.readEvents(session) as AgentLogEvent[];
  }

  protected appendResult(session: SessionId, call: string, ok: boolean, output: string): void {
    const preview = output.length > PREVIEW_CHARS ? `${output.slice(0, 200)}…` : output;
    const spill = preview === output ? undefined : this.d.store.putBlob("tool-output", output);
    this.append(session, { type: "tool_result", call, ok, bytes: Buffer.byteLength(output), preview, ...outputHead(output, preview), ...(spill ? { spill } : {}) });
  }

  /** A tool's result: the tool's own preview (else the output's head), with the full output spilled when it differs. */
  protected appendToolResult(session: SessionId, call: string, ok: boolean, full: string, preview?: string): void {
    const shown = preview ?? (full.length > PREVIEW_CHARS ? `${full.slice(0, 200)}…` : full);
    const spill = shown === full ? undefined : this.d.store.putBlob("tool-output", full);
    this.append(session, {
      type: "tool_result", call, ok, bytes: Buffer.byteLength(full), preview: shown, ...outputHead(full, shown), ...(spill ? { spill } : {}),
    });
  }

  /** Calls waiting on the user: `turn_paused` was written and no result exists yet. */
  protected openPauses(evs: AgentLogEvent[]): OpenPause[] {
    const done = new Set<string>();
    const paused = new Set<string>();
    for (const e of evs) {
      if (e.type === "tool_result") done.add(e.call);
      else if (e.type === "turn_paused") paused.add(e.waiting_for);
    }
    const out: OpenPause[] = [];
    for (const e of evs) {
      if (e.type !== "tool_call" || done.has(e.call)) continue;
      const id = typeof e.input.id === "string" ? e.input.id : e.call;
      if (paused.has(id)) out.push({ call: e.call, tool: e.tool, id });
    }
    return out;
  }

  /**
   * An approval card whose task no longer waits (answered through another path, or the worker moved on)
   * would block the lead forever: close it so worker reports wake the lead again.
   */
  protected closeStaleApprovals(session: SessionId, evs: AgentLogEvent[]): AgentLogEvent[] {
    const calls = new Map(evs.flatMap((e) => (e.type === "tool_call" ? [[e.call, e] as const] : [])));
    const stale = this.openPauses(evs).filter((p) => {
      if (p.tool !== "oasis.request_approval") return false;
      const task = this.d.store.get<{ status?: { kind?: string } }>("tasks", String(calls.get(p.call)?.input.task));
      return task !== undefined && task.status?.kind !== "waiting";
    });
    if (!stale.length) return evs;
    for (const p of stale) this.appendResult(session, p.call, true, "The task no longer waits on this approval. The worker has moved on.");
    return this.events(session);
  }

  /** Calls with no result that are not waiting on the user. */
  private dangling(evs: AgentLogEvent[]): ToolCallEv[] {
    const done = new Set<string>();
    for (const e of evs) if (e.type === "tool_result") done.add(e.call);
    const open = new Set(this.openPauses(evs).map((p) => p.call));
    return evs.filter((e): e is ToolCallEv & typeof e => e.type === "tool_call" && !done.has(e.call) && !open.has(e.call));
  }

  /** Writes interrupted results for dangling calls and the closing `turn_ended`. Returns whether work was cut off. */
  private closeOpenTurn(session: SessionId, evs: AgentLogEvent[], start: number): boolean {
    const dangling = this.dangling(evs);
    for (const c of dangling) this.appendResult(session, c.call, false, INTERRUPTED_TEXT);
    const paused = this.openPauses(this.events(session)).length > 0;
    const interrupted = dangling.length > 0 || !paused;
    let tokensIn = 0;
    let tokensOut = 0;
    let cost = 0;
    let priced = false;
    for (const u of this.d.store.listUsage(evs[start]!.ts)) {
      const v = u.value as UsageRecord;
      if (u.session !== session || v.kind !== "request") continue;
      tokensIn += v.context_tokens;
      tokensOut += v.output;
      if (v.cost !== undefined) {
        cost += v.cost;
        priced = true;
      }
    }
    this.append(session, {
      type: "turn_ended", tokens_in: tokensIn, tokens_out: tokensOut, ...(priced ? { cost } : {}), ...(interrupted ? { interrupted: true } : {}),
    });
    return interrupted;
  }

  // ---- Triggers ----

  /** Events after the latest `context` event: nothing in them has reached a request yet. */
  protected fresh(evs: AgentLogEvent[]): AgentLogEvent[] {
    let i = evs.length;
    while (i > 0 && evs[i - 1]!.type !== "context") i--;
    return evs.slice(i);
  }

  protected isTrigger(e: AgentLogEvent): boolean {
    return e.type === "user_message" || e.type === "worker_report" || (e.type === "user_action" && WAKE_ACTIONS.has(e.action));
  }

  private wantsTurn(workspace: string): boolean {
    const evs = this.closeStaleApprovals(this.session(workspace), this.events(this.session(workspace)));
    // Waiting for a usage limit to reset: new messages wait for the resumed turn, which reads them all.
    const park = this.parkedOn(evs);
    if (park && park.resumeAt > this.d.clock.now().getTime()) return false;
    const fresh = this.fresh(evs).filter((e) => this.isTrigger(e));
    if (!fresh.length) return false;
    // A session waiting on the user wakes only for a typed message; others wait for the answer.
    if (this.openPauses(evs).length && !fresh.some((e) => e.type === "user_message")) return false;
    return true;
  }

  // ---- Usage limits ----

  /** The latest `error` with `resume_at`, when it is still in force (its reset is ahead), else undefined. */
  private limitError(evs: AgentLogEvent[]): (LimitPark & { at: number }) | undefined {
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i]!;
      if (e.type !== "error" || !e.resume_at) continue;
      const t = Date.parse(e.resume_at);
      return Number.isNaN(t) ? undefined : { seq: e.seq, resumeAt: t, at: i, ...(e.fallback_model ? { fallback: e.fallback_model } : {}) };
    }
    return undefined;
  }

  /**
   * The session waits for a limit reset: the latest limit error has no fallback and no turn started after it. A turn
   * the user retried by hand clears it. Read from the log, so a restart sees the same.
   */
  private parkedOn(evs: AgentLogEvent[]): LimitPark | undefined {
    const e = this.limitError(evs);
    if (!e || e.fallback || evs.slice(e.at + 1).some((x) => x.type === "turn_started")) return undefined;
    return { seq: e.seq, resumeAt: e.resumeAt };
  }

  /** The model and stream for this workspace's next request: the fallback while a limit with one is in force. */
  protected active(workspace: string): { model: Model<Api>; streamFn: StreamFn } {
    const e = this.limitError(this.events(this.session(workspace)));
    if (e?.fallback && e.resumeAt > this.d.clock.now().getTime()) {
      const fb = this.resolveFallback();
      if (fb && fb.spec === e.fallback) return fb;
    }
    return { model: this.d.model, streamFn: this.streamFn };
  }

  private resolveFallback(): { spec: string; model: Model<Api>; streamFn: StreamFn } | undefined {
    const fb = this.d.fallback?.();
    if (!fb) return undefined;
    if (this.fallbackCache?.spec !== fb.spec) this.fallbackCache = { ...fb, streamFn: withRetry(fb.streamFn, this.d.retry) };
    return this.fallbackCache;
  }

  /** At the reset, run the stopped turn again, unless a turn already ran (a retry by hand). */
  protected armResume(workspace: string, park: LimitPark): void {
    if (this.armed.get(workspace) === park.seq) return;
    this.armed.set(workspace, park.seq);
    const fire = (): void => {
      if (this.armed.get(workspace) === park.seq) this.armed.delete(workspace);
      const now = this.parkedOn(this.events(this.session(workspace)));
      if (now?.seq !== park.seq) return;
      // Timers top out near 24.8 days: fired early, it arms again.
      if (park.resumeAt > this.d.clock.now().getTime()) return this.armResume(workspace, park);
      void this.enqueue(workspace, () => this.runTurn(workspace)).catch(() => undefined);
    };
    const ms = Math.min(MAX_TIMER_MS, Math.max(1000, park.resumeAt - this.d.clock.now().getTime() + 1000));
    if (this.d.setTimer) this.d.setTimer(fire, ms);
    else setTimeout(fire, ms).unref();
  }

  // ---- Request building ----

  protected pushback(): Pushback {
    return this.d.pushback?.() ?? this.d.store.get<{ pushback?: Pushback }>("settings", "global")?.pushback ?? "balanced";
  }

  private limitFor(workspace: string): number {
    const ws = this.d.store.get<Workspace & { context_limit?: number }>("workspaces", workspace);
    return contextLimit(this.d.contextLimit?.(workspace) ?? ws?.context_limit, this.active(workspace).model.contextWindow);
  }

  private buildOptions(workspace: string, pushback: Pushback): BuildOptions {
    const snap = promptSnapshot(this.d.store, this.d.clock, workspace);
    const m = this.active(workspace).model;
    return {
      system: systemPrompt(pushback, snap.layer),
      tools: this.decls,
      model: { api: m.api, provider: m.provider, id: m.id },
      wire: wireName,
      getBlob: (id) => this.d.store.getBlob(id),
      attachment: (id) => loadAttachment(attachmentsDir(this.d.store.dataDir), this.d.store.get<Workspace>("workspaces", workspace)?.folder, id),
      vision: m.input.includes("image"),
      limits: this.limits,
    };
  }

  /** The prompt's pushback comes from the logged `context` line, so a request rebuilds from the log alone. */
  private build(workspace: string, evs: AgentLogEvent[], extra: Partial<BuildOptions> = {}): BuiltRequest {
    let level: Pushback | undefined = extra.context?.pushback;
    for (let i = evs.length - 1; level === undefined && i >= 0; i--) {
      const e = evs[i]!;
      if (e.type === "context") level = e.pushback;
    }
    return buildRequest(evs, { ...this.buildOptions(workspace, level ?? this.pushback()), ...extra });
  }

  /** Live state for the `context` event: tasks, PRs, plan, plan limits, and what waits on the user. */
  protected contextBody(workspace: string, evs: AgentLogEvent[]): ContextBody {
    const s = this.d.store;
    const plans = s.list<Plan>("plans", workspace);
    // The current plan is the one proposed last; versions count within one plan id, never across plans.
    const lastId = [...evs].reverse().find((e) => e.type === "tool_call" && e.tool === "oasis.propose_plan" && typeof e.input.id === "string");
    const current = lastId?.type === "tool_call" ? plans.filter((p) => p.id === lastId.input.id) : [];
    const latest = (current.length ? current : plans).reduce<Plan | undefined>((a, p) => (!a || p.version >= a.version ? p : a), undefined);
    const pending: ContextEvent["pending"] = { asks: [], approvals: [], memory: [] };
    for (const p of this.openPauses(evs)) {
      const slot = PENDING_BY_TOOL[p.tool];
      if (slot) pending[slot].push(p.id);
    }
    return {
      tasks: s.list<Task>("tasks", workspace).map((t) => ({ id: t.id, title: t.title, status: t.status.kind })),
      prs: s.list<PullRequest>("prs", workspace).map((p) => ({ id: p.id, ...(p.number ? { number: p.number } : {}), task: p.task, state: p.state })),
      plan: latest ? { id: latest.id, version: latest.version } : null,
      plan_limits: s.list<PlanLimit>("limits").map((l) => {
        const w = l.windows.reduce<(typeof l.windows)[number] | undefined>((a, x) => (!a || x.used > a.used ? x : a), undefined);
        return { provider: l.provider, ...(l.plan ? { plan: l.plan } : {}), ...(w ? { used: w.used, resets_at: w.resets_at } : {}) };
      }),
      pending,
      pushback: this.pushback(),
    };
  }

  // ---- A turn ----

  protected async runTurn(workspace: string): Promise<void> {
    const session = this.session(workspace);
    const st: TurnState = { tokensIn: 0, tokensOut: 0, cost: 0, priced: false, paused: false, limitFinal: false, requests: 0, args: new Map(), turn: 0 };
    let crash: string | undefined;
    try {
      if (this.d.getBilling) this.billing = await this.d.getBilling().catch(() => this.billing);
      // `on_return`: the idle rule is checked on the log as it was before the new message, then compacts before the request.
      if (this.compactCfg().idleMode === "on_return") {
        const all = this.events(session);
        let cut = all.length;
        while (cut > 0 && all[cut - 1]!.type !== "context") cut--;
        if (cut > 0 && this.idleDue(workspace, all.slice(0, cut)) !== undefined) await this.compactIdle(workspace, all.slice(0, cut));
      }
      await this.compactBySize(workspace, st, true);
      let evs = this.events(session);
      // A message typed while the agent waited on the user answers nothing: close those calls and go on.
      const open = this.openPauses(evs);
      if (open.length && this.fresh(evs).some((e) => e.type === "user_message")) {
        for (const p of open) this.appendResult(session, p.call, false, "The user wrote a new message instead of answering. Their message follows.");
        evs = this.events(session);
      }
      const dry = this.build(workspace, evs, { context: this.contextBody(workspace, evs) });
      const use = this.active(workspace);
      st.model = use.model;
      const started = this.append(session, {
        type: "turn_started", runtime: "oasis", model: use.model.id, billing: this.billing,
        context_tokens: estimateMessagesTokens(dry.messages),
      });
      st.turn = started.seq;
      const tools = this.agentTools(workspace, session);
      const context: AgentContext = { messages: dry.messages, tools };
      const level = this.d.thinking ?? (use.model.reasoning ? "high" : "off");
      const config: AgentLoopConfig = {
        model: use.model,
        reasoning: level === "off" ? undefined : level,
        sessionId: session,
        getApiKey: this.d.getApiKey,
        toolExecution: "sequential",
        convertToLlm: (m) => m as Message[],
        transformContext: () => this.prepareRequest(workspace, session, st),
        getSteeringMessages: async () => (st.requests ? this.pending(session, (e) => e.type === "user_message") : []),
        getFollowUpMessages: async () => this.pending(session, (e) => this.isTrigger(e)),
        beforeToolCall: async () => (st.limitFinal ? { block: true, terminate: true, reason: LIMIT_NOTE } : undefined),
        finishTurn: () => (st.paused || st.limitFinal ? { action: "end" } : undefined),
      };
      await runAgentLoopContinue(context, config, (ev) => this.onLoopEvent(workspace, session, st, ev), undefined, use.streamFn);
    } catch (e) {
      crash = e instanceof Error ? e.message : String(e);
    }
    try {
      const failure = crash ?? st.failed;
      const park = this.closeTurn(session, st, failure, crash !== undefined);
      if (park?.fallback) void this.enqueue(workspace, () => this.runTurn(workspace)).catch(() => undefined);
      else if (park) this.armResume(workspace, park);
    } catch {
      // The store is gone (daemon stopping): recovery closes this turn on the next start.
    }
    if (this.d.balance) void Promise.resolve(this.d.balance.poll()).catch(() => undefined);
  }

  /**
   * Logs the error (if any) and `turn_ended`. A usage limit with a known reset returns the park: the turn runs again
   * at `resume_at`, or now on the fallback model when one is set and this turn did not already use it.
   */
  protected closeTurn(session: SessionId, st: TurnState, failure: string | undefined, crashed: boolean, extra: { vendor_session?: string } = {}): LimitPark | undefined {
    for (const c of this.dangling(this.events(session))) this.appendResult(session, c.call, false, INTERRUPTED_TEXT);
    let park: LimitPark | undefined;
    if (failure !== undefined) {
      const now = this.d.clock.now();
      const code = crashed ? "internal_error" : failureCode(failure);
      const resets = crashed ? undefined : parseResetsAt(failure, now);
      const limited = code === "rate_limited" || code === "quota_exceeded";
      // The lead's own plan windows know the reset when the error text does not (a Claude plan's 429).
      const onLead = st.model === undefined || st.model === this.d.model;
      const apiWait = this.billing === "api" ? new Date(now.getTime() + API_LIMIT_WAIT_MS).toISOString() : undefined;
      const resumeAt = limited ? resets ?? (onLead ? this.d.limitResetAt?.(this.billing) ?? apiWait : undefined) : undefined;
      const future = resumeAt !== undefined && Date.parse(resumeAt) > now.getTime() ? new Date(resumeAt).toISOString() : undefined;
      const fb = future && onLead ? this.resolveFallback() : undefined;
      const e = this.append(session, {
        type: "error", code, message: failure, ...(resets ? { resets_at: resets } : {}),
        ...(future ? { resume_at: future } : {}), ...(fb ? { fallback_model: fb.spec } : {}),
      });
      if (future) park = { seq: e.seq, resumeAt: Date.parse(future), ...(fb ? { fallback: fb.spec } : {}) };
    }
    this.append(session, {
      type: "turn_ended", tokens_in: st.tokensIn, tokens_out: st.tokensOut, ...(st.priced ? { cost: st.cost } : {}), ...extra,
    });
    return park;
  }

  /** Runs before every request: compact if needed, append `context`, rebuild the input from the log. */
  private async prepareRequest(workspace: string, session: SessionId, st: TurnState): Promise<AgentMessage[]> {
    await this.compactBySize(workspace, st);
    const evs = this.events(session);
    const body = this.contextBody(workspace, evs);
    const ctx = this.append(session, { type: "context", ...body }) as AgentLogEvent;
    const built = this.build(workspace, [...evs, ctx]);
    st.limitFinal = built.limitFinal;
    st.requests++;
    st.reqStart = this.d.clock.now();
    return built.messages;
  }

  /** Placeholder loop messages for events that arrived mid-turn: the request itself is rebuilt from the log. */
  private pending(session: SessionId, pick: (e: AgentLogEvent) => boolean): AgentMessage[] {
    return this.fresh(this.events(session))
      .filter(pick)
      .map((e): UserMessage => ({ role: "user", content: e.type === "user_message" ? e.text : e.type, timestamp: Date.parse(e.ts) }));
  }

  private agentTools(workspace: string, session: SessionId): AgentTool<any>[] {
    return [...this.tools.values()].map((t) => ({
      name: wireName(t.name),
      label: t.name,
      description: t.description,
      parameters: t.schema as object,
      executionMode: "sequential" as const,
      replay: t.effect === "readOnly" ? ("safe" as const) : ("never" as const),
      execute: async (callId: string, params: unknown, signal?: AbortSignal) => {
        const r = await t.run(params, { workspace, session, call: callId, store: this.d.store, clock: this.d.clock, signal });
        return {
          content: [{ type: "text" as const, text: r.output ?? r.preview }],
          details: { ok: r.ok, preview: r.preview },
          isError: !r.ok,
          terminate: t.effect === "needsUser" && r.ok,
        };
      },
    }));
  }

  private onLoopEvent(workspace: string, session: SessionId, st: TurnState, ev: Parameters<NonNullable<Parameters<typeof runAgentLoopContinue>[2]>>[0]): void {
    switch (ev.type) {
      case "message_update": {
        const a = ev.assistantMessageEvent;
        if (a.type === "text_delta" && a.delta) this.d.bus?.emit("delta", { session, turn: st.turn, text: a.delta });
        break;
      }
      case "message_end":
        if (ev.message.role === "assistant") this.onAssistant(session, st, ev.message as AssistantMessage);
        break;
      case "tool_execution_start":
        st.args.set(ev.toolCallId, ev.args);
        break;
      case "tool_execution_end": {
        const tool = this.byWire.get(ev.toolName);
        if (tool?.effect === "needsUser" && !ev.isError && ev.result?.terminate === true) {
          const id = (st.args.get(ev.toolCallId) as { id?: unknown } | undefined)?.id;
          this.append(session, { type: "turn_paused", waiting_for: typeof id === "string" ? id : ev.toolCallId });
          st.paused = true;
          break;
        }
        const out = textOf((ev.result?.content ?? []) as { type: string; text?: string }[]);
        const preview = (ev.result?.details as { preview?: string } | undefined)?.preview;
        this.appendToolResult(session, ev.toolCallId, !ev.isError, out, preview);
        break;
      }
    }
  }

  /** One finished provider response: usage record, then its blocks as events (all before any tool runs). */
  private onAssistant(session: SessionId, st: TurnState, m: AssistantMessage): void {
    this.d.recorder?.response(session, m);
    const failed = m.stopReason === "error" || m.stopReason === "aborted";
    if (!failed || m.usage.totalTokens > 0) {
      const rec = usageRecord("request", st.model ?? this.d.model, this.billing, m.usage, st.reqStart ?? this.d.clock.now());
      this.d.store.addUsage(session, rec);
      st.tokensIn += rec.context_tokens;
      st.tokensOut += rec.output;
      if (rec.cost !== undefined) {
        st.cost += rec.cost;
        st.priced = true;
      }
    }
    if (failed) {
      st.failed = m.errorMessage ?? m.stopReason;
      return;
    }
    let first = true;
    for (const c of m.content) {
      if (c.type === "thinking") {
        const hidden = c.redacted === true || !c.thinking.trim();
        const replay = c.thinking || c.thinkingSignature ? this.d.store.putBlob("thinking-replay", JSON.stringify(c)) : undefined;
        const tokens = first && m.usage.reasoning ? m.usage.reasoning : undefined;
        first = false;
        this.append(session, {
          type: "thinking", visibility: hidden ? "hidden" : "full", ...(hidden ? {} : { text: c.thinking }),
          ...(tokens ? { tokens } : {}), ...(replay ? { replay } : {}),
        });
      } else if (c.type === "text") {
        if (c.text) this.append(session, { type: "assistant_text", text: c.text });
      } else {
        this.append(session, { type: "tool_call", call: c.id, tool: this.byWire.get(c.name)?.name ?? c.name, input: c.arguments as Record<string, unknown> });
      }
    }
  }

  // ---- Compaction ----

  private compactCfg(): CompactSettings {
    return this.d.compact?.() ?? compactSettings(this.d.store.get<Partial<Settings>>("settings", "global"));
  }


  /**
   * Before a request. At a turn boundary (`boundary`): tier 1, prune, when the cache is cold or the point is crossed
   * by a margin. Then tier 2, the rolling summary, when still over its ratio.
   */
  private async compactBySize(workspace: string, st: TurnState, boundary = false): Promise<void> {
    const cfg = this.compactCfg();
    const limit = this.limitFor(workspace);
    const session = this.session(workspace);
    let evs = this.events(session);
    let total = estimateMessagesTokens(this.build(workspace, evs).messages);
    if (boundary && shouldPrune(total, limit, cfg.pruneRatio, lastRequestAt(evs), this.d.clock.now())) {
      if (this.pruneNow(workspace, cfg)) {
        evs = this.events(session);
        total = estimateMessagesTokens(this.build(workspace, evs).messages);
      }
    }
    if (st.compactFailed || !overSizeLimit(total, limit, cfg.summaryRatio)) return;
    await this.compactNow(workspace, "size").catch(() => {
      st.compactFailed = true; // best effort: the turn goes on uncompacted
    });
  }

  /** The idle floor: the whole request context must be over it. */
  private idleFloor(): number {
    return this.d.minIdleTokens ?? this.compactCfg().idleMinTokens ?? IDLE_MIN_CONTEXT;
  }

  /** Idle minutes when the idle rule fires. `evs`: the log to judge (default: all of it). */
  private idleDue(workspace: string, evs: AgentLogEvent[] = this.events(this.session(workspace))): number | undefined {
    const context = estimateMessagesTokens(this.build(workspace, evs).messages);
    return idleMinutes(evs, this.d.clock.now(), context, this.d.idleMs ?? IDLE_MS, this.idleFloor());
  }

  /** Idle: tier 1 first (the cache is cold anyway), then tier 2 when the context is still over the idle floor. */
  private async compactIdle(workspace: string, judged?: AgentLogEvent[]): Promise<void> {
    const minutes = this.idleDue(workspace, judged);
    if (minutes === undefined) return;
    this.pruneNow(workspace, this.compactCfg());
    const evs = this.events(this.session(workspace));
    if (estimateMessagesTokens(this.build(workspace, evs).messages) < this.idleFloor()) return;
    await this.compactNow(workspace, "idle", minutes).catch(() => undefined);
  }

  /**
   * Tier 1. Records where the prune point is; the request builder stubs old tool output and drops old thinking
   * below it. No model call. Returns undefined when nothing is old enough or the saving is under the floor.
   */
  private pruneNow(workspace: string, cfg: CompactSettings): Extract<AgentLogEvent, { type: "compacted" }> | undefined {
    const session = this.session(workspace);
    const evs = this.events(session);
    const view = buildView(evs);
    const at = keptTailStart(view.events, cfg.keepTurns);
    if (at === 0) return undefined;
    const before = view.events[at]!.seq;
    const prev = view.pruneBefore ?? 0;
    if (before <= prev) return undefined;
    const tools = new Map<string, string>();
    for (const e of view.events) if (e.type === "tool_call") tools.set(e.call, e.tool);
    let results = 0;
    let thinking = 0;
    for (const e of view.events) {
      if (e.seq < prev || e.seq >= before) continue;
      if (e.type === "thinking") thinking++;
      else if (e.type === "tool_result" && isPrunableResult(tools.get(e.call) ?? "", e.bytes ?? e.preview?.length ?? 0)) results++;
    }
    if (!results && !thinking) return undefined;
    const tokensBefore = estimateMessagesTokens(this.build(workspace, evs).messages);
    const body = { type: "compacted", reason: "prune", tokens_before: tokensBefore, tokens_after: 0, summary: "", prune_before_seq: before, pruned_results: results, pruned_thinking: thinking } as const;
    const probe = { ...body, seq: Number.MAX_SAFE_INTEGER, ts: this.d.clock.now().toISOString(), session } as AgentLogEvent;
    const after = estimateMessagesTokens(this.build(workspace, [...evs, probe]).messages);
    if (tokensBefore - after < MIN_PRUNE_SAVING) return undefined;
    return this.append(session, { ...body, tokens_after: after }) as Extract<AgentLogEvent, { type: "compacted" }>;
  }

  /**
   * Before a tier-2 summary: one short model step that records the decisions the lead has not recorded yet. It
   * sends the lead's own request (same system prompt, tools and log, so the provider's cache covers it) plus one
   * instruction, and runs only `oasis.record_decision` calls from the reply. Best effort: a failure never blocks
   * the summary.
   */
  private async recordPendingDecisions(workspace: string, keepFrom: number): Promise<void> {
    const tool = this.tools.get("oasis.record_decision");
    if (!tool) return;
    const session = this.session(workspace);
    const evs = this.events(session);
    const input = this.build(workspace, evs, { context: this.contextBody(workspace, evs) }).messages;
    // The model does not see seqs, so the instruction lists the user messages about to leave its context.
    const index = evs.filter((e) => e.type === "user_message" && e.seq < keepFrom).slice(-60)
      .map((e) => `${e.seq}: ${(e as { text: string }).text.replace(/\s+/g, " ").slice(0, 100)}`);
    const ask: UserMessage = {
      role: "user", timestamp: this.d.clock.now().getTime(),
      content: `${DECISION_PROMPT}${index.length ? `\n\nUser messages about to be summarized (seq: start of text):\n${index.join("\n")}` : ""}`,
    };
    const startedAt = this.d.clock.now();
    const apiKey = await this.d.getApiKey?.(this.d.model.provider);
    const reply = await (await this.streamFn(this.d.model, normalizeContext({ messages: [...input, ask] }), {
      sessionId: session, ...(apiKey ? { apiKey } : {}),
    })).result();
    if (reply.stopReason === "error" || reply.stopReason === "aborted") return;
    this.d.store.addUsage(session, usageRecord("compaction", this.d.model, this.billing, reply.usage, startedAt));
    let n = 0;
    for (const c of reply.content) {
      if (c.type !== "toolCall" || c.name !== wireName(tool.name) || n >= 8) continue;
      n++;
      await tool.run(c.arguments, { workspace, session, call: `decisions-${c.id}`, store: this.d.store, clock: this.d.clock });
    }
  }

  /** By hand: tier 1, then tier 2. Returns the summary event, else the prune event, else undefined. */
  private async compactManual(workspace: string): Promise<Extract<AgentLogEvent, { type: "compacted" }> | undefined> {
    const pruned = this.pruneNow(workspace, this.compactCfg());
    return (await this.compactNow(workspace, "manual")) ?? pruned;
  }

  /** Tier 2: summarize all but the verbatim tail (`keepTurns` turns, `keepTokens` tokens), fold in the previous summary. */
  private async compactNow(workspace: string, reason: "idle" | "size" | "manual", idle?: number): Promise<Extract<AgentLogEvent, { type: "compacted" }> | undefined> {
    const session = this.session(workspace);
    const cfg = this.compactCfg();
    const viewEvents = buildView(this.events(session)).events;
    // Everything fits the tail budget but we are still over the limit: fall back to keeping only the last turn.
    let cut = summaryCut(viewEvents, cfg.keepTurns, cfg.keepTokens);
    if (cut === 0) cut = summaryCut(viewEvents, 1, 0);
    if (cut === 0) return undefined;
    const keepFrom = viewEvents[cut]!.seq;
    await this.recordPendingDecisions(workspace, keepFrom).catch(() => undefined);
    const evs = this.events(session);
    const before = estimateMessagesTokens(this.build(workspace, evs).messages);
    // The summary reads only what it replaces: the log up to the kept part, and no live state.
    const input = this.build(workspace, evs, { upto: keepFrom - 1, context: null }).messages;
    const ask: UserMessage = { role: "user", content: COMPACTION_PROMPT, timestamp: this.d.clock.now().getTime() };
    const startedAt = this.d.clock.now();
    const alt = cfg.model ? this.d.summaryModel?.(cfg.model) : undefined;
    const model = alt?.model ?? this.d.model;
    const stream = alt ? withRetry(alt.streamFn, this.d.retry) : this.streamFn;
    const apiKey = await this.d.getApiKey?.(model.provider);
    const reply = await (await stream(model, normalizeContext({ messages: [...input, ask] }), {
      toolChoice: "none", sessionId: session, ...(apiKey ? { apiKey } : {}),
    })).result();
    if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? "compaction failed");
    this.d.store.addUsage(session, usageRecord("compaction", model, this.billing, reply.usage, startedAt));
    const summary = reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim();
    if (!summary) throw new Error("compaction returned no summary");
    const used = alt ? { summary_model: `${model.provider}/${model.id}` } : {};
    const probe = { seq: Number.MAX_SAFE_INTEGER, ts: this.d.clock.now().toISOString(), session, type: "compacted", reason, tokens_before: before, tokens_after: 0, summary, keep_from_seq: keepFrom } as AgentLogEvent;
    const after = estimateMessagesTokens(this.build(workspace, [...evs, probe]).messages);
    const e = this.append(session, {
      type: "compacted", reason, ...(idle !== undefined ? { idle_minutes: idle } : {}), tokens_before: before, tokens_after: after, summary, keep_from_seq: keepFrom, ...used,
    });
    promptSnapshot(this.d.store, this.d.clock, workspace, true); // memory notes take effect here
    return e as Extract<AgentLogEvent, { type: "compacted" }>;
  }
}
