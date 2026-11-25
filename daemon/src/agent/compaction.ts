// Compaction rules (daemon/agent-loop.md, "Compaction"). Pure decisions here; the model calls are in lead.ts.
// Tier 1, prune (no model call): over `compact_prune_ratio` of the context limit, at a turn boundary, when the
// provider cache is cold or the prune point is crossed by a margin: old tool output becomes stubs, old thinking goes.
// Tier 2, rolling summary: over `compact_summary_ratio` before a request, 50 minutes without a message (only when
// the context is over `compact_idle_min_tokens`, default 60K; prune first; `compact_idle_mode` picks before the cache
// expires, when the user returns, or never), and by hand. The last user turns stay verbatim: at most `compact_keep_turns`
// turns and `compact_keep_tokens` tokens, never less than the last turn. Tasks, PRs, plans, pending asks and active decisions come back in
// every `context` event, so the summary does not carry them.

import type { AgentLogEvent, CompactIdleMode, Settings } from "../contract/index.ts";

export const PRUNE_RATIO = 0.5;
export const SIZE_RATIO = 0.8;
export const KEEP_TURNS = 4;
export const KEEP_TOKENS = 12_000;
/** The provider cache is likely cold after this long without a request. */
export const CACHE_COLD_MS = 5 * 60 * 1000;
/** A warm cache is spent anyway once the context is this far past the prune point (share of the limit). */
export const PRUNE_MARGIN = 0.1;
/** A prune must save at least this many tokens, or it is skipped. */
export const MIN_PRUNE_SAVING = 2_000;
/** Anthropic's prompt cache lives 1 hour; summarizing at 50 minutes still reuses the cached prefix. */
export const IDLE_MS = 50 * 60 * 1000;
export const MIN_IDLE_TOKENS = 20_000;
/** Idle compaction runs only when the whole request context is over this (setting `compact_idle_min_tokens`). */
export const IDLE_MIN_CONTEXT = 60_000;
export const IDLE_MODES = ["before_cache_expiry", "on_return", "never"] as const satisfies readonly CompactIdleMode[];

export interface CompactSettings {
  pruneRatio: number;
  summaryRatio: number;
  keepTurns: number;
  keepTokens: number;
  /** `provider/model` for summaries; undefined = the lead's own. */
  model?: string;
  /** Idle compaction needs at least this many context tokens. Absent = 60,000. */
  idleMinTokens?: number;
  /** When idle compaction runs. Absent = `before_cache_expiry`. */
  idleMode?: CompactIdleMode;
}

export const DEFAULT_COMPACT: CompactSettings = { pruneRatio: PRUNE_RATIO, summaryRatio: SIZE_RATIO, keepTurns: KEEP_TURNS, keepTokens: KEEP_TOKENS };

/** Reads the settings entity, falling back to defaults for anything absent or out of range. */
export function compactSettings(s: Partial<Settings> | undefined): CompactSettings {
  const ratio = (v: number | undefined, d: number): number => (typeof v === "number" && v > 0 && v <= 1 ? v : d);
  const summaryRatio = ratio(s?.compact_summary_ratio, SIZE_RATIO);
  let pruneRatio = ratio(s?.compact_prune_ratio, PRUNE_RATIO);
  if (pruneRatio >= summaryRatio) pruneRatio = Math.min(PRUNE_RATIO, summaryRatio / 2);
  const keep = s?.compact_keep_turns;
  const tokens = s?.compact_keep_tokens;
  return {
    pruneRatio, summaryRatio,
    keepTurns: typeof keep === "number" && Number.isInteger(keep) && keep >= 2 && keep <= 100 ? keep : KEEP_TURNS,
    keepTokens: typeof tokens === "number" && Number.isInteger(tokens) && tokens >= 2_000 && tokens <= 200_000 ? tokens : KEEP_TOKENS,
    ...(s?.compact_model?.includes("/") ? { model: s.compact_model } : {}),
    idleMinTokens: typeof s?.compact_idle_min_tokens === "number" && Number.isInteger(s.compact_idle_min_tokens) && s.compact_idle_min_tokens >= 0 ? s.compact_idle_min_tokens : IDLE_MIN_CONTEXT,
    idleMode: (IDLE_MODES as readonly string[]).includes(s?.compact_idle_mode ?? "") ? (s!.compact_idle_mode as CompactIdleMode) : "before_cache_expiry",
  };
}

export const COMPACTION_PROMPT = `Write the summary that will replace the start of this conversation in your context. Write it for yourself, in Markdown. Cover:
- What the user asked for and how the work went, in order, briefly.
- Open questions and anything the user has not answered.
- What each open task is for, in one line each.
- What the user cares about: preferences, constraints, how they like to work.
If the conversation starts with an earlier summary, fold it into yours: keep what still matters, drop what is settled.
Leave out tasks, pull requests, plans, pending asks and the active decisions: the live state gives them back every request. Leave out tool output you can read again. Do not call tools. Reply with the summary only.`;

export const DECISION_PROMPT = `Before this conversation is summarized, check it for decisions the user made that you have not recorded yet (the live state lists the recorded ones). A decision is a choice the user made that should hold later: a technology, a scope limit, a rule, a rejected option. Call oasis.record_decision once for each, with the why, the options that were rejected, and source_seq set to the seq of the user messages it came from (find them with oasis.search_history if you need to). Record nothing that is already listed, and nothing that was only discussed. If there is nothing new, reply "none". Call no other tool.`;

/** Context limit in tokens: the workspace setting, else the model's full window. */
export function contextLimit(setting: number | undefined, modelWindow: number): number {
  return setting && setting > 0 ? Math.min(setting, modelWindow) : modelWindow;
}

export function overSizeLimit(contextTokens: number, limit: number, ratio: number = SIZE_RATIO): boolean {
  return contextTokens > limit * ratio;
}

/** Time of the last request the provider saw, from the log: the last assistant part or `turn_ended`. */
export function lastRequestAt(all: AgentLogEvent[]): number | undefined {
  for (let i = all.length - 1; i >= 0; i--) {
    const t = all[i]!.type;
    if (t === "turn_ended" || t === "assistant_text" || t === "tool_call" || t === "thinking") return Date.parse(all[i]!.ts);
  }
  return undefined;
}

/**
 * Tier 1 decision. Over the prune point, and either the cache is cold (no request for 5 minutes, so a rewrite costs
 * nothing extra) or the context is a margin past the point (a warm cache is not worth keeping).
 */
export function shouldPrune(contextTokens: number, limit: number, ratio: number, lastRequest: number | undefined, now: Date, force = false): boolean {
  if (contextTokens <= limit * ratio) return false;
  if (force) return true;
  const cold = lastRequest === undefined || now.getTime() - lastRequest >= CACHE_COLD_MS;
  return cold || contextTokens > limit * (ratio + PRUNE_MARGIN);
}

const MESSAGE_TYPES = new Set<AgentLogEvent["type"]>(["user_message", "assistant_text", "user_answer"]);

/**
 * Idle rule: the last message is at least 50 minutes old and nothing has been compacted since.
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
  if (all.slice(last + 1).some((e) => e.type === "compacted" && e.reason !== "prune")) return undefined;
  if (messageTokens < minTokens) return undefined;
  const ms = now.getTime() - Date.parse(all[last]!.ts);
  return ms >= idleMs ? Math.floor(ms / 60_000) : undefined;
}
