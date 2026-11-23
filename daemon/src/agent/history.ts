// `oasis.search_history`: search a workspace's whole session log, past every compaction. Read-only, pure.

import type { AgentLogEvent } from "../contract/index.ts";

export interface HistoryHit {
  seq: number;
  ts: string;
  /** Event type, with the tool name for calls and results. */
  kind: string;
  snippet: string;
}

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 30;
const SNIPPET_RADIUS = 110;
const MAX_SCAN_CHARS = 200_000;

/** The searchable text of one event, or undefined when it holds none. */
function textOf(e: AgentLogEvent, tools: Map<string, string>, blob: (id: string) => string | undefined): { kind: string; text: string } | undefined {
  switch (e.type) {
    case "user_message": return { kind: "user_message", text: e.text };
    case "assistant_text": return { kind: "assistant_text", text: e.text };
    case "user_answer":
      return { kind: "user_answer", text: [e.text, ...(e.answers ?? []).map((a) => `${a.question ?? ""} ${a.text ?? ""}`)].filter(Boolean).join("\n") };
    case "tool_call": return { kind: `tool_call ${e.tool}`, text: `${e.tool} ${JSON.stringify(e.input)}` };
    case "tool_result": {
      const full = e.spill ? blob(e.spill) : undefined;
      return { kind: `tool_result ${tools.get(e.call) ?? ""}`.trim(), text: (full ?? e.output ?? e.preview ?? "").slice(0, MAX_SCAN_CHARS) };
    }
    case "decision":
      return { kind: `decision ${e.id}`, text: [e.title, e.decision, e.why, ...(e.rejected ?? [])].join("\n") };
    case "decision_updated": return { kind: `decision_updated ${e.id}`, text: `${e.status} ${e.note ?? ""}` };
    case "compacted": return e.summary ? { kind: "compacted", text: e.summary } : undefined;
    case "worker_report": return { kind: "worker_report", text: `tasks ${e.tasks.join(", ")}` };
    default: return undefined;
  }
}

function snippet(text: string, at: number, len: number): string {
  const from = Math.max(0, at - SNIPPET_RADIUS);
  const to = Math.min(text.length, at + len + SNIPPET_RADIUS);
  const body = text.slice(from, to).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${body}${to < text.length ? "…" : ""}`;
}

/** Events whose text holds every term of `query` (case-insensitive), best first (more hits, then newer). */
export function searchHistory(
  all: readonly AgentLogEvent[], query: string, limit: number, blob: (id: string) => string | undefined,
): HistoryHit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const tools = new Map<string, string>();
  for (const e of all) if (e.type === "tool_call") tools.set(e.call, e.tool);
  const scored: { hit: HistoryHit; score: number }[] = [];
  for (const e of all) {
    const t = textOf(e, tools, blob);
    if (!t) continue;
    const low = t.text.toLowerCase();
    let score = 0;
    let first = -1;
    let firstLen = 0;
    let all_ = true;
    for (const term of terms) {
      const at = low.indexOf(term);
      if (at < 0) {
        all_ = false;
        break;
      }
      if (first < 0 || at < first) {
        first = at;
        firstLen = term.length;
      }
      score += 1 + (low.split(term).length - 1);
    }
    if (!all_) continue;
    scored.push({ score, hit: { seq: e.seq, ts: e.ts, kind: t.kind, snippet: snippet(t.text, first, firstLen) } });
  }
  scored.sort((a, b) => b.score - a.score || b.hit.seq - a.hit.seq);
  return scored.slice(0, Math.max(1, Math.min(limit, MAX_LIMIT))).map((s) => s.hit);
}

export function renderHits(hits: HistoryHit[]): string {
  return hits.map((h) => `[seq ${h.seq} · ${h.ts} · ${h.kind}] ${h.snippet}`).join("\n");
}
