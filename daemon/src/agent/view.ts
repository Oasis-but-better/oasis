// What the model can see of a session log: the latest tier-2 summary, the events before it that it kept verbatim
// (`keep_from_seq`; older logs: the last two user turns), and every event after it. Tier-1 prunes (`compacted` with
// reason "prune") do not cut the log: they set `pruneBefore`, and the request builder stubs old tool output and drops
// old thinking below it. Pure functions over log lines.

import type { AgentLogEvent } from "../contract/index.ts";

/** Events that can reach the model. `turn_started` is kept only to know which model wrote a reply. */
const MODEL_TYPES = new Set<AgentLogEvent["type"]>([
  "user_message", "user_answer", "user_action", "worker_report",
  "thinking", "assistant_text", "tool_call", "tool_result", "turn_started",
]);

const ASSISTANT_PART = new Set<AgentLogEvent["type"]>(["thinking", "assistant_text", "tool_call"]);

export interface View {
  /** Markdown summary of everything before `events`, if the session was compacted. */
  summary?: string;
  events: AgentLogEvent[];
  /** Tier 1: tool results and thinking with a lower seq are pruned (the highest prune point in the log). */
  pruneBefore?: number;
}

/** Tool results under this size are kept: a stub would not be smaller. */
export const PRUNE_MIN_BYTES = 400;

/** Tools whose result is the user's answer or a record: never pruned. */
const KEEP_RESULTS = new Set(["oasis.ask_user", "oasis.propose_plan", "oasis.request_approval", "oasis.propose_memory", "oasis.env_propose", "oasis.env_request", "oasis.record_decision"]);

export const isPrunableResult = (tool: string, bytes: number): boolean => bytes >= PRUNE_MIN_BYTES && !KEEP_RESULTS.has(tool);

/** `[output of <tool> <short target> removed — run it again to see it]` */
export function pruneStub(tool: string, input: Record<string, unknown>): string {
  const pick = ["file_path", "path", "pattern", "command", "url", "query", "task", "pr", "repo", "id"].map((k) => input[k]).find((v) => typeof v === "string" || typeof v === "number");
  const first = pick ?? Object.values(input).find((v) => typeof v === "string");
  const target = first === undefined ? "" : String(first).replace(/\s+/g, " ").trim();
  const short = target.length > 60 ? `${target.slice(0, 59)}…` : target;
  return `[output of ${tool}${short ? ` ${short}` : ""} removed — run it again to see it]`;
}

const isModelEvent = (e: AgentLogEvent): boolean => MODEL_TYPES.has(e.type);

/** Start of the assistant message a part at index `i` belongs to. */
function groupStart(events: AgentLogEvent[], i: number): number {
  let j = i;
  while (j > 0 && ASSISTANT_PART.has(events[j - 1]!.type)) j--;
  return j;
}

/** Moves `start` back to cover any assistant message whose tool call is still unanswered before it. */
function coverOpenCalls(events: AgentLogEvent[], start: number): number {
  const answered = new Set<string>();
  for (const e of events) if (e.type === "tool_result") answered.add(e.call);
  let out = start;
  events.forEach((e, i) => {
    if (e.type === "tool_call" && !answered.has(e.call) && i < start) out = Math.min(out, groupStart(events, i));
  });
  return out;
}

/**
 * Index in `events` where the verbatim tail starts: the `keep`-th last `user_message` (default 2), moved back to
 * cover any assistant message whose tool call is still unanswered. 0 means the tail is everything (nothing to compact).
 */
export function keptTailStart(events: AgentLogEvent[], keep = 2): number {
  const users: number[] = [];
  events.forEach((e, i) => {
    if (e.type === "user_message") users.push(i);
  });
  if (users.length < keep) return 0;
  return coverOpenCalls(events, users[users.length - keep]!);
}

/** Rough size of an event in tokens, from the log fields alone (for sizing the verbatim tail). */
function eventSize(e: AgentLogEvent): number {
  switch (e.type) {
    case "user_message": case "assistant_text": return Math.ceil(e.text.length / 4);
    case "thinking": return e.tokens ?? Math.ceil((e.text?.length ?? 0) / 4);
    case "tool_call": return Math.ceil(JSON.stringify(e.input).length / 4);
    case "tool_result": return Math.ceil((e.bytes ?? e.preview?.length ?? 0) / 4);
    default: return 20;
  }
}

/**
 * Tier 2 cut: where the verbatim tail starts. The tail is the latest user turns, at most `keepTurns` of them and at
 * most `keepTokens` tokens (by `eventSize`), but never less than the last user turn. Everything before it is
 * summarized. 0 means nothing can be summarized.
 */
export function summaryCut(events: AgentLogEvent[], keepTurns: number, keepTokens: number): number {
  const users: number[] = [];
  events.forEach((e, i) => {
    if (e.type === "user_message") users.push(i);
  });
  if (users.length === 0) return 0;
  let start = users[users.length - 1]!;
  let size = 0;
  for (let i = start; i < events.length; i++) size += eventSize(events[i]!);
  for (let k = 2; k <= keepTurns && k <= users.length; k++) {
    const from = users[users.length - k]!;
    for (let i = from; i < start; i++) size += eventSize(events[i]!);
    if (size > keepTokens) break;
    start = from;
  }
  if (start === 0) return 0;
  return coverOpenCalls(events, start);
}

/** The latest tier-2 compaction in `all`, or -1. */
function lastSummary(all: AgentLogEvent[]): number {
  for (let i = all.length - 1; i >= 0; i--) {
    const e = all[i]!;
    if (e.type === "compacted" && e.reason !== "prune") return i;
  }
  return -1;
}

function summaryView(all: AgentLogEvent[]): View {
  const c = lastSummary(all);
  if (c < 0) return { events: all.filter(isModelEvent) };
  const prior = summaryView(all.slice(0, c));
  const compacted = all[c] as Extract<AgentLogEvent, { type: "compacted" }>;
  const kept = compacted.keep_from_seq !== undefined
    ? prior.events.filter((e) => e.seq >= compacted.keep_from_seq!)
    : prior.events.slice(keptTailStart(prior.events));
  return { summary: compacted.summary, events: [...kept, ...all.slice(c + 1).filter(isModelEvent)] };
}

/** The model's view of `all` (one session's lines, oldest first). */
export function buildView(all: AgentLogEvent[]): View {
  const view = summaryView(all);
  let pruneBefore = 0;
  for (const e of all) if (e.type === "compacted" && e.reason === "prune" && e.prune_before_seq !== undefined) pruneBefore = Math.max(pruneBefore, e.prune_before_seq);
  return pruneBefore ? { ...view, pruneBefore } : view;
}
