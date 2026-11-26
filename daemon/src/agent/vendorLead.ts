// The lead on a vendor runtime (daemon/agent-loop.md, "Vendor lead"): Claude Code, Codex, Antigravity or another
// ACP agent runs each turn on the user's own sign-in, through the same `AgentRuntime` the workers use. Oasis's tools
// reach it over MCP (mcp.ts); reading the repos is the vendor's own, read-only.
//
// It is a `LeadAgent`: the queue, pauses, answers, stale approvals, crash recovery, limit parking and the log helpers
// are the same. Only the turn differs. Each turn sends one message built from the log (the events since the last
// `context` line, then the live state); the exact text is a blob on that `context` line, so what the vendor saw is in
// the log. What the vendor does comes back as the lead's own events (`assistant_text`, `thinking`, `tool_call`,
// `tool_result`, `turn_ended` with usage), so the app's chat stays as it is. A pausing tool ends the vendor turn;
// the answer starts a new turn that resumes the vendor session, whose id is on `turn_ended`, so a pause can last
// days and survive a restart.
//
// Compaction is the vendor's own: Oasis does not prune or summarize a vendor session. During a usage limit with
// `lead_fallback_model` set, the turn runs on Oasis's own loop (pi) instead, from the same log.

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentLogEvent, PlanLimit, SessionId, WorkerEvent, WorkerProvider, Workspace } from "../contract/index.ts";
import type { LeadTool } from "../core/index.ts";
import { checkChain } from "../tools/bash.ts";
import type { AgentRuntime, RuntimeRequest, RuntimeSession, SessionAnswer, TurnOutcome } from "../workers/runtime.ts";
import { RawLog } from "../workers/util.ts";
import { attachmentsDir, loadAttachment, renderUserMessage } from "./attachments.ts";
import { LeadAgent, type LeadDeps, type TurnState } from "./lead.ts";
import { isOasisCall, mcpName, mcpTools, type LeadMcpHost } from "./mcp.ts";
import type { UsageRecord } from "./pricing.ts";
import { promptSnapshot, systemPrompt } from "./prompt.ts";
import { contextForModel, describeAction, LIMIT_NOTE, renderAnswer, renderContext, workerReportText } from "./request.ts";
import { estimateTextTokens } from "./tokens.ts";
import { buildView } from "./view.ts";

/** Labels for the prompt and errors. */
export const VENDOR_LABELS: Record<WorkerProvider, string> = {
  "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", kimi: "Kimi",
};

/** The model id that means "no model flag": the CLI's own default. */
export const DEFAULT_VENDOR_MODEL = "default";

/** Nominal window for a vendor lead (the vendor compacts its own session). */
export const VENDOR_WINDOW = 200_000;

/** What a pausing tool returns to the vendor. */
export const PAUSED_TEXT = "Sent to the user. End your turn now with a short line saying what you are waiting for. Their answer arrives as your next message.";
const STILL_PAUSED = "A question is already waiting for the user. Make no more Oasis calls: end your turn now.";
const NO_TURN = "No Oasis turn is running. Stop here.";

/** What the vendor lead may run in its shell; `answer` checks every command against it. */
const LEAD_COMMANDS = "git log/diff/show/status/branch/worktree list (git -C <repo> too), gh pr view/diff/list/checks/status, ls, cat, wc, head, tail, rg, echo, chained with && or ; (no pipes, redirects or $)";

const clipTitle = (s: string): string => (s.length > 120 ? `${s.slice(0, 120)}…` : s);

/** The follow-up after a turn that ended silently on a refusal: the reasons the vendor never saw. */
export function refusalNudge(refused: string[]): string {
  return `[Oasis] Oasis refused ${refused.length === 1 ? "this request" : "these requests"} in your last turn:\n${refused.map((r) => `- ${r}`).join("\n")}\n\nCarry on with the user's request using allowed commands or Oasis's tools (start_worker for anything that changes files, git or GitHub). If you cannot, reply to the user saying what you found and what you need. Always end with a reply to the user.`;
}

/** Added to the lead's prompt on a new vendor session. */
export function vendorNote(label: string): string {
  return `You run inside ${label} as the Oasis workspace agent. Oasis's tools are on the "oasis" MCP server: the rules write them as oasis.<name>, and there they are <name> (ask_user, propose_plan, start_worker, list_tasks, ...). Read the repos with your own read-only tools (Read, Grep, Glob, and read-only shell commands: ${LEAD_COMMANDS}). If Oasis refuses a command, use a simpler allowed one or go on without it, and always end your turn with a reply to the user. Never edit a file and never run a command that changes anything: workers make every change. Do not ask questions with your own question tool: use ask_user. A tool that needs the user (ask_user, propose_plan, request_approval, propose_memory, env_propose, env_request) returns at once; end your turn right after it, and the answer arrives as your next message. Messages that start with [Live state] come from Oasis, not the user.`;
}

/** A stand-in pi model: the lead's model is the vendor's, and Oasis never calls an API for it. */
export function vendorModel(provider: WorkerProvider, id: string | undefined): Model<Api> {
  return {
    id: id ?? DEFAULT_VENDOR_MODEL, name: id ?? DEFAULT_VENDOR_MODEL, api: "vendor" as Api, provider, baseUrl: "",
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: VENDOR_WINDOW, maxTokens: 32_000,
  } as Model<Api>;
}

export interface VendorLeadDeps extends Omit<LeadDeps, "model" | "streamFn" | "billing" | "getBilling"> {
  provider: WorkerProvider;
  runtime: AgentRuntime;
  /** The CLI's model id. Absent or `default`: the CLI's own default. */
  model?: string;
  mcp: LeadMcpHost;
  /** Extra environment for the vendor process (its config folder: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`). */
  env?: (workspace: string) => Record<string, string>;
  /** A lead's vendor session ended (closed, replaced or the daemon stopped): drop what was minted for it (its `oasis run` token). */
  onSessionEnd?: (workspace: string) => void;
  /** Raw vendor lines, one file per session opened. */
  rawDir: string;
  secrets?: () => readonly string[];
  /** Plan windows the vendor reported in the stream. */
  onLimits?: (limits: PlanLimit[]) => void;
}

interface Turn {
  st: TurnState;
  /** A pausing tool ran: no more Oasis calls this turn. */
  paused: boolean;
  calls: number;
  /** Vendor tool calls that went to Oasis's MCP server: their events are the server's. */
  skipped: Set<string>;
  /** Vendor tool calls with no result yet, oldest first. */
  open: string[];
  error?: string;
  /** Why Oasis refused the vendor's requests this turn. The vendor only hears "denied", never the reason. */
  refused: string[];
  /** The vendor wrote to the user after its last refusal. */
  replied: boolean;
  done(r: { outcome?: TurnOutcome; closed?: string }): void;
}

interface Live {
  session: RuntimeSession;
  key: string;
  vendorSession?: string;
  turn?: Turn;
}

export class VendorLead extends LeadAgent {
  readonly provider: WorkerProvider;
  private readonly live = new Map<string, Live>();
  private readonly mcpNames: Set<string>;
  private opened = 0;

  constructor(private readonly v: VendorLeadDeps) {
    const model = v.model && v.model !== DEFAULT_VENDOR_MODEL ? v.model : undefined;
    super({
      ...v, model: vendorModel(v.provider, model), billing: "subscription",
      streamFn: () => {
        throw new Error(`the ${VENDOR_LABELS[v.provider]} lead makes no API calls`);
      },
    });
    this.provider = v.provider;
    this.mcpNames = new Set(mcpTools([...this.tools.values()]).map((t) => mcpName(t.name)));
  }

  /** The vendor compacts its own session: nothing for Oasis to do. */
  override compact(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  override async idleSweep(): Promise<number> {
    return 0;
  }

  /** A typed message during a running turn goes in as a steer, when the runtime takes one; else it waits for the next turn. */
  override notify(workspace: string): Promise<void> {
    const t = this.live.get(workspace)?.turn;
    if (t && !t.paused && this.v.runtime.capabilities().steer) void this.steer(workspace).catch(() => undefined);
    return super.notify(workspace);
  }

  /** Ends every vendor session (daemon shutdown). */
  async closeAll(): Promise<void> {
    for (const [ws, l] of this.live) {
      this.v.mcp.unregister(l.key);
      this.v.onSessionEnd?.(ws);
      this.live.delete(ws);
      await l.session.close().catch(() => undefined);
    }
  }

  // ---- A turn ----

  protected override async runTurn(workspace: string): Promise<void> {
    // During a usage limit with a fallback model, Oasis's own loop runs the turn.
    if (this.active(workspace).model !== this.d.model) return super.runTurn(workspace);
    const session = this.session(workspace);
    const st: TurnState = { tokensIn: 0, tokensOut: 0, cost: 0, priced: false, paused: false, limitFinal: false, requests: 0, args: new Map(), turn: 0 };
    let failure: string | undefined;
    let live: Live | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      let evs = this.events(session);
      // A message typed while the agent waited on the user answers nothing: close those calls and go on.
      const pauses = this.openPauses(evs);
      if (pauses.length && this.fresh(evs).some((e) => e.type === "user_message")) {
        for (const p of pauses) this.appendResult(session, p.call, false, "The user wrote a new message instead of answering. Their message follows.");
        evs = this.events(session);
      }
      const reuse = this.live.get(workspace)?.session.alive() === true;
      const resume = reuse ? undefined : this.vendorSessionOf(evs);
      live = await this.liveSession(workspace, resume);
      const text = this.sendable(workspace, evs, !reuse && resume === undefined);
      const started = this.append(session, {
        type: "turn_started", runtime: this.provider, model: this.d.model.id, billing: "subscription",
        context_tokens: estimateTextTokens(text), ...(live.vendorSession ? { vendor_session: live.vendorSession } : {}),
      });
      st.turn = started.seq;
      const l = live;
      const ended = new Promise<{ outcome?: TurnOutcome; closed?: string }>((resolve) => {
        l.turn = { st, paused: false, calls: 0, skipped: new Set(), open: [], refused: [], replied: false, done: resolve };
      });
      timer = setTimeout(() => void l.session.interrupt().catch(() => undefined), this.limits.maxTurnMs);
      timer.unref();
      const model = this.d.model.id === DEFAULT_VENDOR_MODEL ? undefined : this.d.model.id;
      await l.session.startTurn(text, model ? { model } : {});
      let r = await ended;
      // A vendor told only "denied" often stops without a word. Once per turn, Oasis gives it the reasons and asks it
      // to carry on or reply, so the user never gets a silent end. The text is logged as the `context` input.
      const first = l.turn;
      if (r.closed === undefined && !r.outcome?.failed && first && !first.paused && first.refused.length && !first.replied) {
        const nudge = refusalNudge(first.refused);
        this.append(session, { type: "context", ...this.contextBody(workspace, this.events(session)), vendor_input: this.d.store.putBlob("vendor-input", nudge) });
        const again = new Promise<{ outcome?: TurnOutcome; closed?: string }>((resolve) => {
          l.turn = { st, paused: false, calls: first.calls, skipped: new Set(), open: [], refused: [], replied: false, done: resolve };
        });
        await l.session.startTurn(nudge, model ? { model } : {});
        r = await again;
      }
      const t = l.turn;
      if (r.closed !== undefined) failure = t?.error ?? r.closed;
      else if (r.outcome?.failed) failure = t?.error ?? `${VENDOR_LABELS[this.provider]} turn failed (${r.outcome.failure ?? "error"})`;
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
    } finally {
      if (timer) clearTimeout(timer);
      if (live) live.turn = undefined;
    }
    try {
      const vendor = live?.vendorSession ?? live?.session.sessionId();
      const park = this.closeTurn(session, st, failure, false, vendor ? { vendor_session: vendor } : {});
      if (park?.fallback) void this.enqueue(workspace, () => this.runTurn(workspace)).catch(() => undefined);
      else if (park) this.armResume(workspace, park);
    } catch {
      // The store is gone (daemon stopping): recovery closes this turn on the next start.
    }
  }

  /** The vendor session this workspace's lead last ran on this provider, from the log. */
  private vendorSessionOf(evs: AgentLogEvent[]): string | undefined {
    let runtime: string | undefined;
    let id: string | undefined;
    for (const e of evs) {
      if (e.type === "turn_started") runtime = e.runtime;
      else if (e.type === "turn_ended" && e.vendor_session && runtime === this.provider) id = e.vendor_session;
    }
    return id;
  }

  private async liveSession(workspace: string, resume: string | undefined): Promise<Live> {
    const have = this.live.get(workspace);
    if (have?.session.alive()) return have;
    if (have) {
      this.v.mcp.unregister(have.key);
      this.v.onSessionEnd?.(workspace);
    }
    const ws = this.d.store.get<Workspace>("workspaces", workspace);
    if (!ws) throw new Error(`unknown workspace: ${workspace}`);
    const holder: { live?: Live } = {};
    const reg = await this.v.mcp.register(mcpTools([...this.tools.values()]), (tool, input) => this.mcpCall(workspace, tool, input));
    const raw = new RawLog(join(this.v.rawDir, `lead-${workspace}-${this.provider}-${Date.now()}-${++this.opened}.ndjson`), this.v.secrets);
    const model = this.d.model.id === DEFAULT_VENDOR_MODEL ? undefined : this.d.model.id;
    const session = this.v.runtime.open(
      {
        cwd: ws.folder, env: this.v.env?.(workspace) ?? {}, permission: "approval-required", readOnly: true,
        ...(model ? { model } : {}), mcpServers: [reg.server], ...(resume ? { resume } : {}),
        raw: (line) => raw.line(line),
      },
      (e) => {
        const l = holder.live;
        if (!l) return;
        switch (e.kind) {
          case "session":
            l.vendorSession = e.id;
            return;
          case "event":
            if (l.turn) this.onVendorEvent(workspace, l.turn, e.event);
            return;
          case "request":
            this.answer(ws, l, e.request);
            return;
          case "limits":
            if (e.limits.length) this.v.onLimits?.(e.limits);
            return;
          case "turn_end":
            l.turn?.done({ outcome: e.outcome });
            return;
          case "closed":
            this.v.mcp.unregister(l.key);
            if (this.live.get(workspace) === l) this.v.onSessionEnd?.(workspace);
            l.turn?.done({ closed: e.error || `${VENDOR_LABELS[this.provider]} exited during the turn` });
            return;
        }
      },
    );
    const live: Live = { session, key: reg.key, ...(resume ? { vendorSession: resume } : {}) };
    holder.live = live;
    this.live.set(workspace, live);
    return live;
  }

  /** A mid-turn message: the new user messages and the live state, logged like a turn's input. */
  private async steer(workspace: string): Promise<void> {
    const l = this.live.get(workspace);
    const session = this.session(workspace);
    if (!l?.turn) return;
    const fresh = this.fresh(this.events(session));
    if (!fresh.some((e) => e.type === "user_message")) return;
    const text = this.sendable(workspace, this.events(session), false);
    await l.session.steer(text);
  }

  /**
   * The text for the vendor: on a new session the lead's prompt first, then every input since the last `context`
   * line, then the live state. Appends that `context` line with the text as a blob, so the input is in the log.
   */
  private sendable(workspace: string, evs: AgentLogEvent[], newSession: boolean): string {
    const session = this.session(workspace);
    const parts: string[] = [];
    if (newSession) {
      const snap = promptSnapshot(this.d.store, this.d.clock, workspace);
      parts.push(`${systemPrompt(this.pushback(), snap.layer)}\n\n${vendorNote(VENDOR_LABELS[this.provider])}`);
      // The workspace ran on another lead before: its summary carries over, the rest is in search_history.
      const summary = buildView(evs).summary;
      if (summary) parts.push(`Summary of the conversation so far:\n\n${summary}`);
      else if (evs.some((e) => e.type === "assistant_text")) parts.push("Earlier conversation in this workspace ran on another model. oasis search_history finds anything in it.");
    }
    const calls = new Map(evs.flatMap((e) => (e.type === "tool_call" ? [[e.call, e] as const] : [])));
    const keys = new Set<string>();
    for (const c of calls.values()) {
      keys.add(c.call);
      if (typeof c.input.id === "string") keys.add(c.input.id);
    }
    const ws = this.d.store.get<Workspace>("workspaces", workspace);
    for (const e of this.fresh(evs)) {
      if (e.type === "user_message") {
        const body = e.attachments?.length
          ? renderUserMessage(e.text, e.attachments, (id) => loadAttachment(attachmentsDir(this.d.store.dataDir), ws?.folder, id), false)
          : e.text;
        parts.push(typeof body === "string" ? body : body.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n\n"));
      } else if (e.type === "user_answer") {
        if (!keys.has(e.ask)) parts.push(`[Answer to ${e.ask}]\n${renderAnswer(e)}`);
      } else if (e.type === "tool_result") {
        // Results logged after the vendor's turn ended: the user's answer to a pausing call, or Oasis closing one.
        const c = calls.get(e.call);
        if (!c) continue;
        const full = e.spill ? this.d.store.getBlob(e.spill) : undefined;
        const id = typeof c.input.id === "string" ? ` ${c.input.id}` : "";
        parts.push(`[Result of ${mcpName(c.tool)}${id}]\n${full ? Buffer.from(full).toString("utf8") : e.preview ?? ""}`);
      } else if (e.type === "user_action") {
        parts.push(`[${describeAction(e)}]`);
      } else if (e.type === "worker_report") {
        parts.push(workerReportText(e.tasks));
      }
    }
    const body = this.contextBody(workspace, evs);
    parts.push(renderContext(contextForModel(evs, body)));
    const text = parts.join("\n\n");
    this.append(session, { type: "context", ...body, vendor_input: this.d.store.putBlob("vendor-input", text) });
    return text;
  }

  // ---- What the vendor does ----

  private onVendorEvent(workspace: string, t: Turn, e: WorkerEvent): void {
    const session = this.session(workspace);
    switch (e.type) {
      case "message":
        if (e.role === "assistant" && e.text) {
          this.append(session, { type: "assistant_text", text: e.text });
          t.replied = true;
        }
        return;
      case "thinking": {
        // The vendor's signed copy stays with the vendor: Oasis's loop cannot replay it.
        const { replay: _replay, ...rest } = e;
        this.append(session, rest);
        return;
      }
      case "tool_call": {
        const call = e.call ?? `${this.provider}-${randomUUID().slice(0, 8)}`;
        if (isOasisCall(e.vendor_tool, e.target, this.mcpNames)) {
          t.skipped.add(call);
          return;
        }
        t.open.push(call);
        this.append(session, { type: "tool_call", call, tool: e.vendor_tool, input: toolInput(e.kind, e.target) });
        return;
      }
      case "tool_result": {
        if (e.call && t.skipped.has(e.call)) return;
        const call = e.call && t.open.includes(e.call) ? e.call : e.call ? undefined : t.open[0];
        if (!call) return;
        t.open = t.open.filter((c) => c !== call);
        const full = (e.spill ? this.d.store.getBlob(e.spill) : undefined);
        const text = full ? Buffer.from(full).toString("utf8") : e.output ?? e.summary;
        this.appendToolResult(session, call, e.ok, text, e.summary || undefined);
        return;
      }
      case "usage": {
        t.st.tokensIn += e.tokens_in;
        t.st.tokensOut += e.tokens_out;
        const rec: UsageRecord = {
          kind: "request", provider: this.provider, model: this.d.model.id, billing: "subscription",
          input: e.tokens_in, cache_hit: 0, cache_write: 0, output: e.tokens_out, reasoning: 0, context_tokens: e.tokens_in, cost_source: "none",
        };
        this.d.store.addUsage(session, rec);
        return;
      }
      case "error":
        t.error = e.message ?? e.code;
        return;
      default:
        return;
    }
  }

  /** One Oasis tool call from the vendor: logged and run like the loop's own, then its text goes back over MCP. */
  private async mcpCall(workspace: string, tool: LeadTool, input: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
    const t = this.live.get(workspace)?.turn;
    if (!t) return { text: NO_TURN, isError: true };
    if (t.paused) return { text: STILL_PAUSED, isError: true };
    if (t.calls >= this.limits.maxToolCalls) return { text: LIMIT_NOTE, isError: true };
    t.calls++;
    const session: SessionId = this.session(workspace);
    const call = `${this.provider}-${randomUUID().slice(0, 12)}`;
    this.append(session, { type: "tool_call", call, tool: tool.name, input });
    const r = await tool.run(input, { workspace, session, call, store: this.d.store, clock: this.d.clock })
      .catch((e: unknown) => ({ ok: false, preview: e instanceof Error ? e.message : String(e) }) as { ok: boolean; preview: string; output?: string });
    if (tool.effect === "needsUser" && r.ok) {
      this.append(session, { type: "turn_paused", waiting_for: typeof input.id === "string" ? input.id : call });
      t.paused = true;
      t.st.paused = true;
      return { text: PAUSED_TEXT, isError: false };
    }
    const full = r.output ?? r.preview;
    this.appendToolResult(session, call, r.ok, full, r.preview);
    return { text: full, isError: !r.ok };
  }

  /** The lead is read-only: reads and Oasis's tools go through, edits never, commands only from the read-only list. */
  private answer(ws: Workspace, l: Live, r: RuntimeRequest): void {
    const say = (a: SessionAnswer) => void l.session.respond(r.id, a).catch(() => undefined);
    const refuse = (note: string, what: string) => {
      if (l.turn) {
        l.turn.refused.push(`${what}: ${note}`);
        l.turn.replied = false;
      }
      say({ decision: "deny", note });
    };
    if (r.kind === "question") return refuse("Ask the user with the ask_user tool on the oasis MCP server.", "your question tool");
    if (r.kind === "edit" || r.kind === "permission") {
      return refuse("The lead never edits files or widens its access. Start a worker for any change.", r.title || r.kind);
    }
    if (r.kind === "command") {
      try {
        // The lead may read the workspace folder too (it holds the repos and their .worktrees).
        checkChain(r.title, { repos: [...ws.repos, { ...ws.repos[0]!, path: ws.folder }], cwd: ws.repos[0]?.path ?? ws.folder });
        return say({ decision: "approve", scope: "once" });
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        return refuse(`${why}. The lead runs read-only commands only: ${LEAD_COMMANDS}; a worker does the rest.`, `\`${clipTitle(r.title)}\``);
      }
    }
    return say({ decision: "approve", scope: "once" });
  }
}

/** A vendor tool's one-line target as the input the app's tool rows read. */
function toolInput(kind: string, target: string): Record<string, unknown> {
  if (!target) return {};
  if (kind === "read") return { path: target };
  if (kind === "bash") return { command: target };
  if (kind === "search") return { pattern: target };
  if (kind === "web") return /^https?:/.test(target) ? { url: target } : { query: target };
  return { target };
}
