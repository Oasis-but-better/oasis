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
  AgentLogEvent, Billing, ContextEvent, LogEvent, Plan, PlanLimit, PullRequest, Pushback, SessionId, Task, Workspace,
} from "../contract/index.ts";
import type { Bus, Clock, LeadTool } from "../core/index.ts";
import type { Store } from "../store/index.ts";
import { COMPACTION_PROMPT, contextLimit, idleMinutes, overSizeLimit, IDLE_MS, MIN_IDLE_TOKENS } from "./compaction.ts";
import { promptSnapshot, systemPrompt } from "./prompt.ts";
import { failureCode, parseResetsAt } from "./errors.ts";
import { usageRecord, type UsageRecord } from "./pricing.ts";
import type { Recorder } from "./recorder.ts";
import { buildRequest, INTERRUPTED_TEXT, LIMIT_NOTE, type BuildOptions, type BuiltRequest, type ContextBody, type TurnLimits } from "./request.ts";
import { withRetry, type RetryOptions } from "./retry.ts";
import { estimateMessagesTokens } from "./tokens.ts";
import { buildView, keptTailStart } from "./view.ts";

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
  /** Polled after each turn. */
  balance?: { poll(): Promise<unknown> };
  recorder?: Recorder;
}

export const MAX_TOOL_CALLS = 40;
export const MAX_TURN_MS = 10 * 60 * 1000;

/** Tool-call ids the model sees: providers reject dots in function names. */
export const wireName = (logName: string): string => logName.replace(/\./g, "_");

/** User actions that wake the agent by themselves. Others reach it with the next request. */
const WAKE_ACTIONS = new Set(["merge_pr", "close_pr"]);

const PENDING_BY_TOOL: Record<string, keyof ContextEvent["pending"]> = {
  "oasis.ask_user": "asks",
  "oasis.request_approval": "approvals",
  "oasis.propose_memory": "memory",
};

const PREVIEW_CHARS = 300;

type ToolCallEv = Extract<AgentLogEvent, { type: "tool_call" }>;

interface OpenPause {
  call: string;
  tool: string;
  /** The tool's own id (ask, plan, approval or memory id), else the call id. */
  id: string;
}

type Job = () => Promise<void>;

interface TurnState {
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
}

const textOf = (content: readonly { type: string; text?: string }[]): string => content.map((c) => c.text ?? "").join("");

export class LeadAgent {
  readonly limits: TurnLimits;
  private readonly tools = new Map<string, LeadTool>();
  private readonly byWire = new Map<string, LeadTool>();
  private readonly decls: Tool[];
  private readonly streamFn: StreamFn;
  private readonly billing: Billing;
  private readonly running = new Map<SessionId, Promise<void>>();
  private readonly queues = new Map<SessionId, Job[]>();

  constructor(private readonly d: LeadDeps) {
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

  /** Retry after a stopped turn (the `error` event's Retry button). */
  retry(workspace: string): Promise<void> {
    return this.enqueue(workspace, () => this.runTurn(workspace));
  }

  /** By hand (`session.compact`). Throws when the summary call fails. Returns undefined when there is nothing to compact. */
  compact(workspace: string): Promise<Extract<AgentLogEvent, { type: "compacted" }> | undefined> {
    return this.enqueue(workspace, () => this.compactNow(workspace, "manual"));
  }

  /** One pass of the idle rule over every agent session. Call about once a minute. */
  async idleSweep(): Promise<number> {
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
      // `cut`: work was cut off. `answeredResume`: the answer's result was logged but the next turn never started.
      if (opts.resume && (cut || this.answeredResume(this.events(s)) || this.wantsTurn(ws))) starts.push(ws);
    }
    await Promise.all(starts.map((ws) => this.enqueue(ws, () => this.runTurn(ws))));
    return touched;
  }

  // ---- Queue: one worker per session; turns and compactions never overlap ----

  private enqueue<T>(workspace: string, fn: () => Promise<T>): Promise<T> {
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

  private append(session: SessionId, body: Parameters<Store["appendEvent"]>[1]): LogEvent {
    const e = this.d.store.appendEvent(session, body);
    this.d.bus?.emit("event", e);
    this.d.recorder?.event(e);
    return e;
  }

  private events(session: SessionId): AgentLogEvent[] {
    return this.d.store.readEvents(session) as AgentLogEvent[];
  }

  private appendResult(session: SessionId, call: string, ok: boolean, output: string): void {
    const preview = output.length > PREVIEW_CHARS ? `${output.slice(0, 200)}…` : output;
    const spill = preview === output ? undefined : this.d.store.putBlob("tool-output", output);
    this.append(session, { type: "tool_result", call, ok, bytes: Buffer.byteLength(output), preview, ...(spill ? { spill } : {}) });
  }

  /** Calls waiting on the user: `turn_paused` was written and no result exists yet. */
  private openPauses(evs: AgentLogEvent[]): OpenPause[] {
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
  private fresh(evs: AgentLogEvent[]): AgentLogEvent[] {
    let i = evs.length;
    while (i > 0 && evs[i - 1]!.type !== "context") i--;
    return evs.slice(i);
  }

  private isTrigger(e: AgentLogEvent): boolean {
    return e.type === "user_message" || e.type === "worker_report" || (e.type === "user_action" && WAKE_ACTIONS.has(e.action));
  }

  private wantsTurn(workspace: string): boolean {
    const evs = this.events(this.session(workspace));
    const fresh = this.fresh(evs).filter((e) => this.isTrigger(e));
    if (!fresh.length) return false;
    // A session waiting on the user wakes only for a typed message; others wait for the answer.
    if (this.openPauses(evs).length && !fresh.some((e) => e.type === "user_message")) return false;
    return true;
  }

  // ---- Request building ----

  private pushback(): Pushback {
    return this.d.pushback?.() ?? this.d.store.get<{ pushback?: Pushback }>("settings", "global")?.pushback ?? "balanced";
  }

  private limitFor(workspace: string): number {
    const ws = this.d.store.get<Workspace & { context_limit?: number }>("workspaces", workspace);
    return contextLimit(this.d.contextLimit?.(workspace) ?? ws?.context_limit, this.d.model.contextWindow);
  }

  private buildOptions(workspace: string, pushback: Pushback): BuildOptions {
    const snap = promptSnapshot(this.d.store, this.d.clock, workspace);
    const m = this.d.model;
    return {
      system: systemPrompt(pushback, snap.layer),
      tools: this.decls,
      model: { api: m.api, provider: m.provider, id: m.id },
      wire: wireName,
      getBlob: (id) => this.d.store.getBlob(id),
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
  private contextBody(workspace: string, evs: AgentLogEvent[]): ContextBody {
    const s = this.d.store;
    const plans = s.list<Plan>("plans", workspace);
    const latest = plans.reduce<Plan | undefined>((a, p) => (!a || p.version >= a.version ? p : a), undefined);
    const pending: ContextEvent["pending"] = { asks: [], approvals: [], memory: [] };
    for (const p of this.openPauses(evs)) {
      const slot = PENDING_BY_TOOL[p.tool];
      if (slot) pending[slot].push(p.id);
    }
    return {
      tasks: s.list<Task>("tasks", workspace).map((t) => ({ id: t.id, title: t.title, status: t.status.kind })),
      prs: s.list<PullRequest>("prs", workspace).map((p) => ({ id: p.id, task: p.task, state: p.state })),
      plan: latest ? { id: latest.id, version: latest.version } : null,
      plan_limits: s.list<PlanLimit>("limits").map((l) => {
        const w = l.windows.reduce<(typeof l.windows)[number] | undefined>((a, x) => (!a || x.used > a.used ? x : a), undefined);
        return { provider: l.provider, ...(w ? { used: w.used, resets_at: w.resets_at } : {}) };
      }),
      pending,
      pushback: this.pushback(),
    };
  }

  // ---- A turn ----

  private async runTurn(workspace: string): Promise<void> {
    const session = this.session(workspace);
    const st: TurnState = { tokensIn: 0, tokensOut: 0, cost: 0, priced: false, paused: false, limitFinal: false, requests: 0, args: new Map(), turn: 0 };
    let crash: string | undefined;
    try {
      await this.compactBySize(workspace, st);
      let evs = this.events(session);
      // A message typed while the agent waited on the user answers nothing: close those calls and go on.
      const open = this.openPauses(evs);
      if (open.length && this.fresh(evs).some((e) => e.type === "user_message")) {
        for (const p of open) this.appendResult(session, p.call, false, "The user wrote a new message instead of answering. Their message follows.");
        evs = this.events(session);
      }
      const dry = this.build(workspace, evs, { context: this.contextBody(workspace, evs) });
      const started = this.append(session, {
        type: "turn_started", runtime: "oasis", model: this.d.model.id, billing: this.billing,
        context_tokens: estimateMessagesTokens(dry.messages),
      });
      st.turn = started.seq;
      const tools = this.agentTools(workspace, session);
      const context: AgentContext = { messages: dry.messages, tools };
      const level = this.d.thinking ?? (this.d.model.reasoning ? "high" : "off");
      const config: AgentLoopConfig = {
        model: this.d.model,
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
      await runAgentLoopContinue(context, config, (ev) => this.onLoopEvent(workspace, session, st, ev), undefined, this.streamFn);
    } catch (e) {
      crash = e instanceof Error ? e.message : String(e);
    }
    try {
      const failure = crash ?? st.failed;
      this.closeTurn(session, st, failure, crash !== undefined);
    } catch {
      // The store is gone (daemon stopping): recovery closes this turn on the next start.
    }
    if (this.d.balance) void Promise.resolve(this.d.balance.poll()).catch(() => undefined);
  }

  private closeTurn(session: SessionId, st: TurnState, failure: string | undefined, crashed: boolean): void {
    for (const c of this.dangling(this.events(session))) this.appendResult(session, c.call, false, INTERRUPTED_TEXT);
    if (failure !== undefined) {
      const resets = crashed ? undefined : parseResetsAt(failure, this.d.clock.now());
      this.append(session, {
        type: "error", code: crashed ? "internal_error" : failureCode(failure), message: failure, ...(resets ? { resets_at: resets } : {}),
      });
    }
    this.append(session, {
      type: "turn_ended", tokens_in: st.tokensIn, tokens_out: st.tokensOut, ...(st.priced ? { cost: st.cost } : {}),
    });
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
        const full = out;
        const shown = preview ?? (full.length > PREVIEW_CHARS ? `${full.slice(0, 200)}…` : full);
        const spill = shown === full ? undefined : this.d.store.putBlob("tool-output", full);
        this.append(session, {
          type: "tool_result", call: ev.toolCallId, ok: !ev.isError, bytes: Buffer.byteLength(full), preview: shown, ...(spill ? { spill } : {}),
        });
        break;
      }
    }
  }

  /** One finished provider response: usage record, then its blocks as events (all before any tool runs). */
  private onAssistant(session: SessionId, st: TurnState, m: AssistantMessage): void {
    this.d.recorder?.response(session, m);
    const failed = m.stopReason === "error" || m.stopReason === "aborted";
    if (!failed || m.usage.totalTokens > 0) {
      const rec = usageRecord("request", this.d.model, this.billing, m.usage, st.reqStart ?? this.d.clock.now());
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

  private messageTokens(workspace: string, evs: AgentLogEvent[]): number {
    return estimateMessagesTokens(this.build(workspace, evs).messages.slice(1));
  }

  private async compactBySize(workspace: string, st: TurnState): Promise<void> {
    if (st.compactFailed) return;
    const evs = this.events(this.session(workspace));
    const total = estimateMessagesTokens(this.build(workspace, evs).messages);
    if (!overSizeLimit(total, this.limitFor(workspace))) return;
    await this.compactNow(workspace, "size").catch(() => {
      st.compactFailed = true; // best effort: the turn goes on uncompacted
    });
  }

  private idleDue(workspace: string): number | undefined {
    const evs = this.events(this.session(workspace));
    return idleMinutes(evs, this.d.clock.now(), this.messageTokens(workspace, evs), this.d.idleMs ?? IDLE_MS, this.d.minIdleTokens ?? MIN_IDLE_TOKENS);
  }

  private async compactIdle(workspace: string): Promise<void> {
    const minutes = this.idleDue(workspace);
    if (minutes !== undefined) await this.compactNow(workspace, "idle", minutes).catch(() => undefined);
  }

  private async compactNow(workspace: string, reason: "idle" | "size" | "manual", idle?: number): Promise<Extract<AgentLogEvent, { type: "compacted" }> | undefined> {
    const session = this.session(workspace);
    const evs = this.events(session);
    if (keptTailStart(buildView(evs).events) === 0) return undefined; // the last two user turns are everything
    const input = this.build(workspace, evs).messages;
    const before = estimateMessagesTokens(input);
    const ask: UserMessage = { role: "user", content: COMPACTION_PROMPT, timestamp: this.d.clock.now().getTime() };
    const startedAt = this.d.clock.now();
    const apiKey = await this.d.getApiKey?.(this.d.model.provider);
    const reply = await (await this.streamFn(this.d.model, normalizeContext({ messages: [...input, ask] }), {
      toolChoice: "none", sessionId: session, ...(apiKey ? { apiKey } : {}),
    })).result();
    if (reply.stopReason === "error" || reply.stopReason === "aborted") throw new Error(reply.errorMessage ?? "compaction failed");
    this.d.store.addUsage(session, usageRecord("compaction", this.d.model, this.billing, reply.usage, startedAt));
    const summary = reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n").trim();
    if (!summary) throw new Error("compaction returned no summary");
    const probe = { seq: Number.MAX_SAFE_INTEGER, ts: this.d.clock.now().toISOString(), session, type: "compacted", reason, tokens_before: before, tokens_after: 0, summary } as AgentLogEvent;
    const after = estimateMessagesTokens(this.build(workspace, [...evs, probe]).messages);
    const e = this.append(session, {
      type: "compacted", reason, ...(idle !== undefined ? { idle_minutes: idle } : {}), tokens_before: before, tokens_after: after, summary,
    });
    promptSnapshot(this.d.store, this.d.clock, workspace, true); // memory notes take effect here
    return e as Extract<AgentLogEvent, { type: "compacted" }>;
  }
}
