// Compaction rules (daemon/agent-loop.md, "Compaction"). Pure decisions here; the model call is in lead.ts.
// Triggers: over 80% of the context limit before a request, 1 hour without a message (skipped under 20K message
// tokens), and by hand. The last 2 user turns stay verbatim (view.ts); tasks, PRs, plans and pending asks come back
// in every `context` event, so the summary does not carry them.

import type { AgentLogEvent } from "../contract/index.ts";

export const SIZE_RATIO = 0.8;
export const IDLE_MS = 60 * 60 * 1000;
export const MIN_IDLE_TOKENS = 20_000;

export const COMPACTION_PROMPT = `Write the summary that will replace this conversation in your context. Write it for yourself, in Markdown. Cover:
- Decisions the user made, and why.
- Open questions and anything the user has not answered.
- What each open task is for, in one line each.
- What the user cares about: preferences, constraints, how they like to work.
Leave out tasks, pull requests, plans and pending asks: the live state gives them back every request. Leave out tool output you can read again. Do not call tools. Reply with the summary only.`;

/** Context limit in tokens: the workspace setting, else the model's full window. */
export function contextLimit(setting: number | undefined, modelWindow: number): number {
  return setting && setting > 0 ? Math.min(setting, modelWindow) : modelWindow;
}

export function overSizeLimit(contextTokens: number, limit: number): boolean {
  return contextTokens > limit * SIZE_RATIO;
}

const MESSAGE_TYPES = new Set<AgentLogEvent["type"]>(["user_message", "assistant_text", "user_answer"]);

/**
 * Idle rule: the last message is at least an hour old and nothing has been compacted since.
 * Returns the idle minutes, or undefined when the rule does not fire.
 */
export function idleMinutes(
  all: AgentLogEvent[], now: Date, messageTokens: number, idleMs: number = IDLE_MS, minTokens: number = MIN_IDLE_TOKENS,
): number | undefined {
  let last = -1;
  for (let i = all.length - 1; i >= 0; i--) {
    if (MESSAGE_TYPES.has(all[i]!.type)) {
      last = i;
      break;
    }
  }
  if (last < 0) return undefined;
  if (all.slice(last + 1).some((e) => e.type === "compacted")) return undefined;
  if (messageTokens < minTokens) return undefined;
  const ms = now.getTime() - Date.parse(all[last]!.ts);
  return ms >= idleMs ? Math.floor(ms / 60_000) : undefined;
}
