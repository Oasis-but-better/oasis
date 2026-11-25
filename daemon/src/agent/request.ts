// Request builder: rebuilds the model input from the session log and state only (daemon/agent-loop.md, "One turn").
// Everything the model sees is a function of: the log lines, blobs they reference, the system prompt, and the
// tool declarations. Golden test: a recorded log rebuilds the exact request (request.test.ts).

import {
  createInitialSystemMessage,
  type Api, type AssistantMessage, type Message, type ThinkingContent, type Tool, type ToolCall, type Usage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { AgentLogEvent, ContextEvent, LogEvent, UserActionEvent, UserAnswerEvent } from "../contract/index.ts";
import { renderUserMessage, type AttachmentInput } from "./attachments.ts";
import { activeDecisions, decisionLine } from "./decisions.ts";
import { buildView, isPrunableResult, pruneStub } from "./view.ts";

export type ContextBody = Omit<ContextEvent, "type"> & {
  /** Active decisions, one line each. Derived from the log when the request is built, not stored in `context`. */
  decisions?: string[];
};

export const MAX_TOOL_OUTPUT_CHARS = 40_000;
export const INTERRUPTED_TEXT =
  "Interrupted: the daemon stopped before this call finished. Check the real state before you repeat it.";
export const WAITING_TEXT = "Waiting for the user's answer.";
export const LIMIT_NOTE =
  "Turn limit reached: make no more tool calls this turn. Report where you stand: what is done, what is open, what needs the user.";

export interface TurnLimits {
  maxToolCalls: number;
  maxTurnMs: number;
}

export interface BuildOptions {
  /** Full system prompt (layers 1 and 2). */
  system: string;
  /** Tool declarations, wire names. */
  tools: Tool[];
  model: { api: Api; provider: string; id: string };
  /** Log tool name to the name the provider sees. */
  wire: (logName: string) => string;
  getBlob: (id: string) => Uint8Array | undefined;
  /** Loads an uploaded attachment by id (daemon/agent-loop.md, "Attachments"). Absent: the message carries the ids as text. */
  attachment?: (id: string) => AttachmentInput | undefined;
  /** The model takes image input (`input` in pi-ai's catalog entry). Images go in as image blocks only then. */
  vision?: boolean;
  limits: TurnLimits;
  /** Include only lines with seq up to this (golden rebuilds). */
  upto?: number;
  /** Replaces the last logged `context` event. `null`: send none. */
  context?: ContextBody | null;
}

export interface BuiltRequest {
  messages: Message[];
  /** True when this request is the turn's last: the per-turn tool or time cap was hit. */
  limitFinal: boolean;
}

const ZERO_USAGE: Usage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const ts = (e: { ts: string }): number => Date.parse(e.ts);
const text = (b: Uint8Array | undefined): string | undefined => (b ? Buffer.from(b).toString("utf8") : undefined);
const clip = (s: string): string => (s.length > MAX_TOOL_OUTPUT_CHARS ? `${s.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[truncated]` : s);

/** The user's answer as the tool result the model reads. */
export function renderAnswer(a: UserAnswerEvent): string {
  if (a.skipped) return "The user skipped this.";
  if (a.answers?.length) {
    return a.answers
      .map((x, i) => `${x.question ?? `Question ${i + 1}`}: ${x.text ?? (x.pick !== undefined ? `option ${x.pick}` : "(no answer)")}`)
      .join("\n");
  }
  return a.text ?? (a.pick !== undefined ? `option ${a.pick}` : "(no answer)");
}

export function describeAction(a: UserActionEvent): string {
  const parts = [a.action];
  if (a.plan) parts.push(`plan ${a.plan}`);
  if (a.pr !== undefined) parts.push(a.pr_number ? `PR #${a.pr_number} (id ${a.pr})` : `PR id ${a.pr} (no GitHub PR)`);
  if (a.method) parts.push(`method ${a.method}`);
  if (a.repo) parts.push(a.repo);
  return `The user did this in the app: ${parts.join(", ")}.`;
}

export const workerReportText = (tasks: readonly number[]): string => `[Worker report] Tasks ${tasks.join(", ")} changed. Read their state before you act.`;

/** The `context` body the model reads: live state plus the active decisions, derived from the log. */
export function contextForModel(all: readonly AgentLogEvent[], ctx: ContextBody): ContextBody {
  const decisions = activeDecisions(all).map(decisionLine);
  return {
    tasks: ctx.tasks, prs: ctx.prs, plan: ctx.plan, plan_limits: ctx.plan_limits, pending: ctx.pending,
    ...(decisions.length ? { decisions } : {}),
  };
}

export function renderContext(ctx: ContextBody, note?: string): string {
  return `[Live state. Not from the user.]\n${JSON.stringify(ctx)}${note ? `\n\n${note}` : ""}`;
}

/** True when the current turn passed its tool-call or time cap. Derived from log lines only. */
export function turnLimitReached(all: AgentLogEvent[], limits: TurnLimits): boolean {
  let start = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.type === "turn_started") {
      start = i;
      break;
    }
  }
  if (start < 0) return false;
  let calls = 0;
  for (let i = start + 1; i < all.length; i++) if (all[i]!.type === "tool_call") calls++;
  return calls >= limits.maxToolCalls || ts(all[all.length - 1]!) - ts(all[start]!) >= limits.maxTurnMs;
}

export function buildRequest(events: LogEvent[], o: BuildOptions): BuiltRequest {
  const all = (events as AgentLogEvent[]).filter((e) => o.upto === undefined || e.seq <= o.upto);
  const view = buildView(all);
  const paused = new Set<string>();
  for (const e of all) if (e.type === "turn_paused") paused.add(e.waiting_for);
  const answers = all.filter((e): e is Extract<AgentLogEvent, { type: "user_answer" }> => e.type === "user_answer");

  // Every call id and tool-supplied id (ask, plan, approval, memory) in view, so answers map to their call.
  const callKeys = new Set<string>();
  for (const e of view.events) {
    if (e.type !== "tool_call") continue;
    callKeys.add(e.call);
    if (typeof e.input.id === "string") callKeys.add(e.input.id);
  }
  const results = new Map<string, Extract<AgentLogEvent, { type: "tool_result" }>>();
  for (const e of view.events) if (e.type === "tool_result" && !results.has(e.call)) results.set(e.call, e);

  const messages: Message[] = [];
  const sys = createInitialSystemMessage(o.system, o.tools);
  if (sys) messages.push(sys);
  const user = (content: UserMessage["content"], at: number): UserMessage => ({ role: "user", content, timestamp: at });
  if (view.summary !== undefined) {
    messages.push(user(`Summary of the conversation so far, written by you before it was compacted:\n\n${view.summary}`, 0));
  }

  let modelId = o.model.id;
  const evs = view.events;
  const pruneBefore = view.pruneBefore ?? 0;
  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]!;
    switch (e.type) {
      case "turn_started":
        modelId = e.model;
        break;
      case "user_message":
        messages.push(user(
          e.attachments?.length && o.attachment
            ? renderUserMessage(e.text, e.attachments, o.attachment, o.vision === true)
            : e.attachments?.length ? `${e.text}\n[attachments: ${e.attachments.join(", ")}]` : e.text,
          ts(e),
        ));
        break;
      case "user_answer":
        if (!callKeys.has(e.ask)) messages.push(user(`[Answer to ${e.ask}]\n${renderAnswer(e)}`, ts(e)));
        break;
      case "user_action":
        if (!(e.action === "start_plan" && e.plan && callKeys.has(e.plan))) messages.push(user(`[${describeAction(e)}]`, ts(e)));
        break;
      case "worker_report":
        messages.push(user(workerReportText(e.tasks), ts(e)));
        break;
      case "thinking":
      case "assistant_text":
      case "tool_call": {
        let j = i;
        const content: AssistantMessage["content"] = [];
        const calls: Extract<AgentLogEvent, { type: "tool_call" }>[] = [];
        for (; j < evs.length; j++) {
          const p = evs[j]!;
          if (p.type === "thinking") {
            if (p.seq < pruneBefore) continue; // tier 1: old thinking is dropped
            const raw = p.replay ? text(o.getBlob(p.replay)) : undefined;
            if (raw) content.push(JSON.parse(raw) as ThinkingContent);
            else if (p.text) content.push({ type: "thinking", thinking: p.text });
          } else if (p.type === "assistant_text") {
            content.push({ type: "text", text: p.text });
          } else if (p.type === "tool_call") {
            calls.push(p);
            content.push({ type: "toolCall", id: p.call, name: o.wire(p.tool), arguments: p.input } as ToolCall);
          } else break;
        }
        const at = ts(e);
        if (content.length) {
          messages.push({
            role: "assistant",
            content,
            api: o.model.api,
            provider: o.model.provider,
            model: modelId,
            usage: ZERO_USAGE,
            stopReason: calls.length ? "toolUse" : "stop",
            timestamp: at,
          });
        }
        for (const c of calls) {
          const r = results.get(c.call);
          const key = typeof c.input.id === "string" ? c.input.id : undefined;
          const ans = answers.find((a) => a.ask === c.call || (key !== undefined && a.ask === key));
          let body: string;
          let isError = false;
          if (r) {
            body = clip(text(r.spill ? o.getBlob(r.spill) : undefined) ?? r.preview ?? "");
            isError = !r.ok;
            // Tier 1: an old, large tool output becomes a stub (the same rule the prune event counted by).
            if (r.seq < pruneBefore && isPrunableResult(c.tool, r.bytes ?? body.length)) body = pruneStub(c.tool, c.input);
          } else if (ans) {
            body = renderAnswer(ans);
          } else if (paused.has(c.call) || (key !== undefined && paused.has(key))) {
            body = WAITING_TEXT;
          } else {
            body = INTERRUPTED_TEXT;
            isError = true;
          }
          messages.push({
            role: "toolResult",
            toolCallId: c.call,
            toolName: o.wire(c.tool),
            content: [{ type: "text", text: body }],
            isError,
            timestamp: r ? ts(r) : at,
          });
        }
        i = j - 1;
        break;
      }
      case "tool_result":
        break; // placed after its call; an orphan (its call was compacted away) is dropped
    }
  }

  const limitFinal = turnLimitReached(all, o.limits);
  const ctx = o.context === undefined ? [...all].reverse().find((e): e is ContextEvent & { seq: number; ts: string; session: never } => e.type === "context") : o.context;
  if (ctx) {
    messages.push(user(renderContext(contextForModel(all, ctx), limitFinal ? LIMIT_NOTE : undefined), 0));
  } else if (limitFinal) {
    messages.push(user(LIMIT_NOTE, 0));
  }
  return { messages, limitFinal };
}
