// The chat view's model: a workspace's lead log (plus the streamed reply and live tasks) turned into rows and cards.
// Pure. A card is open until its tool result or answer shows up in the log.

import type { AgentLogEvent, Plan, PlanTask, Task } from "../contract/index.ts";
import type { ClientState } from "./client.ts";

export interface AskQuestion {
  question: string;
  options: string[];
  multi: boolean;
}

export type ChatRow =
  | { kind: "user"; text: string }
  | { kind: "agent"; text: string }
  | { kind: "tool"; call: string; tool: string; summary: string; status: "running" | "ok" | "failed"; preview?: string }
  | { kind: "ask"; call: string; questions: AskQuestion[]; open: boolean }
  | { kind: "plan"; id: string; version: number | undefined; tasks: PlanTask[]; started: boolean; open: boolean }
  | { kind: "approval"; call: string; task: number; command: string; reason?: string; open: boolean; workerCall?: string }
  | { kind: "memory"; call: string; note: string; reason: string; open: boolean }
  | { kind: "note"; text: string }
  | { kind: "error"; text: string };

export type Card = Extract<ChatRow, { kind: "ask" | "plan" | "approval" | "memory" }>;

export interface ChatView {
  rows: ChatRow[];
  /** The reply as streamed so far. */
  streaming: string | undefined;
  /** The first open card: what the keyboard answers. */
  card: Card | undefined;
  workers: Task[];
  /** A turn is running (started, not ended or paused). */
  busy: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** One short line for a tool call's input. */
export function toolSummary(tool: string, input: Record<string, unknown>): string {
  const pick = ["path", "pattern", "command", "url", "query", "task", "title", "repo"].find((k) => input[k] !== undefined);
  const v = pick ? String(input[pick]) : "";
  return (v.length > 70 ? v.slice(0, 69) + "…" : v).replace(/\s+/g, " ");
}

function questionsOf(input: Record<string, unknown>): AskQuestion[] {
  const qs = input.questions;
  if (Array.isArray(qs) && qs.length > 0) {
    return qs.map((q) => {
      const o = q as { question?: unknown; options?: unknown; multi?: unknown };
      return { question: str(o.question), options: Array.isArray(o.options) ? o.options.map(String) : [], multi: o.multi === true };
    });
  }
  return [{ question: str(input.question), options: Array.isArray(input.options) ? input.options.map(String) : [], multi: false }];
}

export function chatView(state: ClientState, workspace: string): ChatView {
  const session = `agent:${workspace}`;
  const events = (state.events[session] ?? []) as readonly AgentLogEvent[];
  const results = new Map<string, { ok: boolean; preview?: string }>();
  const answered = new Set<string>();
  for (const e of events) {
    if (e.type === "tool_result") results.set(e.call, { ok: e.ok, ...(e.preview ? { preview: e.preview } : {}) });
    if (e.type === "user_answer") answered.add(e.ask);
  }
  const tasks = state.tasks.filter((t) => t.workspace === workspace);
  const rows: ChatRow[] = [];
  let busy = false;
  for (const e of events) {
    switch (e.type) {
      case "user_message": rows.push({ kind: "user", text: e.text }); break;
      case "assistant_text": rows.push({ kind: "agent", text: e.text }); break;
      case "turn_started": busy = true; break;
      case "turn_ended": busy = false; break;
      case "turn_paused": busy = false; break;
      case "error": rows.push({ kind: "error", text: e.message ?? e.code }); busy = false; break;
      case "compacted": rows.push({ kind: "note", text: `${e.reason === "prune" ? "pruned" : "compacted"} (${e.reason}): ${e.tokens_before} to ${e.tokens_after} tokens` }); break;
      case "decision": rows.push({ kind: "note", text: `Decision recorded: ${e.title}` }); break;
      case "tool_call": {
        const input = e.input;
        const done = results.has(e.call) || answered.has(str(input.id));
        if (e.tool === "oasis.ask_user") rows.push({ kind: "ask", call: str(input.id), questions: questionsOf(input), open: !done });
        else if (e.tool === "oasis.propose_plan") {
          const id = str(input.id);
          const versions = Object.values(state.plans).filter((p: Plan) => p.id === id);
          const latest = versions.reduce<Plan | undefined>((m, p) => (!m || p.version > m.version ? p : m), undefined);
          // Each call made its own version: match it by its tasks. Only the latest version can still be started.
          const sent = JSON.stringify(input.tasks ?? null);
          const own = versions.find((p) => JSON.stringify(p.tasks) === sent) ?? latest;
          const started = own?.started ?? false;
          const isLatest = own !== undefined && own === latest;
          rows.push({ kind: "plan", id, version: own?.version, tasks: (input.tasks as PlanTask[] | undefined) ?? own?.tasks ?? [], started, open: isLatest && !started });
        } else if (e.tool === "oasis.request_approval") {
          const task = Number(input.task);
          const waiting = tasks.find((t) => t.id === task)?.status.kind === "waiting";
          // The daemon keys an approval by the worker's call id; the lead names its card freely. Send the worker's.
          const needed = [...(state.events[`worker:${task}`] ?? [])].reverse().find((w) => w.type === "approval_needed") as { call?: string } | undefined;
          rows.push({
            kind: "approval", call: str(input.id), task, command: str(input.command), ...(needed?.call ? { workerCall: needed.call } : {}),
            ...(input.reason ? { reason: str(input.reason) } : {}), open: !done && (tasks.some((t) => t.id === task) ? waiting : true),
          });
        } else if (e.tool === "oasis.propose_memory") {
          rows.push({ kind: "memory", call: str(input.id), note: str(input.note), reason: str(input.reason), open: !done });
        } else {
          const r = results.get(e.call);
          rows.push({
            kind: "tool", call: e.call, tool: e.tool, summary: toolSummary(e.tool, input),
            status: r ? (r.ok ? "ok" : "failed") : "running", ...(r?.preview ? { preview: r.preview } : {}),
          });
        }
        break;
      }
      default: break;
    }
  }
  const delta = state.deltas[session];
  return {
    rows,
    streaming: delta && delta.text !== "" ? delta.text : undefined,
    card: rows.find((r): r is Card => (r.kind === "ask" || r.kind === "plan" || r.kind === "approval" || r.kind === "memory") && r.open),
    workers: tasks,
    busy: busy || delta !== undefined,
  };
}

/** `ask.answer` args for an ask card, given the chosen option indexes (or typed text) per question. */
export function askAnswers(card: Extract<ChatRow, { kind: "ask" }>, picks: { pick?: number[]; text?: string }[]) {
  return card.questions.map((q, i) => {
    const p = picks[i] ?? {};
    if (p.text !== undefined) return { question: q.question, text: p.text };
    const chosen = (p.pick ?? []).map((n) => q.options[n]).filter((x): x is string => x !== undefined);
    return q.multi || chosen.length !== 1
      ? { question: q.question, text: chosen.join(", ") }
      : { question: q.question, pick: p.pick![0]!, text: chosen[0]! };
  });
}
