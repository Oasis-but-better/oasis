// What the model can see of a session log: the latest compaction summary, the last two user turns before it
// (kept verbatim), and every event after it. Pure functions over log lines.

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
}

const isModelEvent = (e: AgentLogEvent): boolean => MODEL_TYPES.has(e.type);

/** Start of the assistant message a part at index `i` belongs to. */
function groupStart(events: AgentLogEvent[], i: number): number {
  let j = i;
  while (j > 0 && ASSISTANT_PART.has(events[j - 1]!.type)) j--;
  return j;
}

/**
 * Index in `events` where the verbatim tail starts: the second-last `user_message`, moved back to cover any
 * assistant message whose tool call is still unanswered. 0 means the tail is everything (nothing to compact).
 */
export function keptTailStart(events: AgentLogEvent[]): number {
  const users: number[] = [];
  events.forEach((e, i) => {
    if (e.type === "user_message") users.push(i);
  });
  if (users.length < 2) return 0;
  let start = users[users.length - 2]!;
  const answered = new Set<string>();
  for (const e of events) if (e.type === "tool_result") answered.add(e.call);
  events.forEach((e, i) => {
    if (e.type === "tool_call" && !answered.has(e.call) && i < start) start = Math.min(start, groupStart(events, i));
  });
  return start;
}

/** The model's view of `all` (one session's lines, oldest first). */
export function buildView(all: AgentLogEvent[]): View {
  let c = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i]!.type === "compacted") {
      c = i;
      break;
    }
  }
  if (c < 0) return { events: all.filter(isModelEvent) };
  const prior = buildView(all.slice(0, c));
  const compacted = all[c] as Extract<AgentLogEvent, { type: "compacted" }>;
  return {
    summary: compacted.summary,
    events: [...prior.events.slice(keptTailStart(prior.events)), ...all.slice(c + 1).filter(isModelEvent)],
  };
}
