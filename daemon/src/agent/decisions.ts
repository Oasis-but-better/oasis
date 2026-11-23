// The decision log (daemon/agent-loop.md, "Decision log"). Decisions live in the agent session as `decision` events;
// only the user changes one, with `decision_updated`. The current state of each is a pure function of the log.

import type { AgentLogEvent, DecisionStatus } from "../contract/index.ts";

export interface DecisionView {
  id: string;
  title: string;
  decision: string;
  why: string;
  rejected: string[];
  source_seq: number[];
  /** When it was recorded. */
  ts: string;
  /** Seq of the `decision` event. */
  seq: number;
  status: DecisionStatus;
  /** The user's note on the latest status change. */
  note?: string;
  /** When the status last changed. */
  updated_ts?: string;
}

/** Every decision with its latest status, oldest first. `upto` stops at a seq (golden rebuilds). */
export function decisionsFrom(all: readonly AgentLogEvent[], upto?: number): DecisionView[] {
  const out = new Map<string, DecisionView>();
  for (const e of all) {
    if (upto !== undefined && e.seq > upto) break;
    if (e.type === "decision") {
      if (out.has(e.id)) continue; // first write wins; ids are unique per workspace
      out.set(e.id, {
        id: e.id, title: e.title, decision: e.decision, why: e.why, rejected: e.rejected ?? [], source_seq: e.source_seq ?? [],
        ts: e.ts, seq: e.seq, status: "active",
      });
    } else if (e.type === "decision_updated") {
      const d = out.get(e.id);
      if (!d) continue;
      d.status = e.status;
      d.updated_ts = e.ts;
      if (e.note !== undefined) d.note = e.note;
      else delete d.note;
    }
  }
  return [...out.values()];
}

export const activeDecisions = (all: readonly AgentLogEvent[], upto?: number): DecisionView[] =>
  decisionsFrom(all, upto).filter((d) => d.status === "active");

/** Next id for a workspace: `d<n+1>`. */
export function nextDecisionId(all: readonly AgentLogEvent[]): string {
  let n = 0;
  for (const e of all) {
    if (e.type !== "decision") continue;
    const m = /^d(\d+)$/.exec(e.id);
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `d${n + 1}`;
}

const clip = (s: string, max: number): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** One line for the live state of every request: `d3: Title: what was decided`. Full text: oasis.read_decision. */
export const decisionLine = (d: DecisionView): string => `${d.id}: ${clip(d.title, 80)}: ${clip(d.decision, 120)}`;

/** Full text for `oasis.read_decision`. */
export function decisionText(d: DecisionView): string {
  return [
    `${d.id} [${d.status}] ${d.title}`,
    `Recorded: ${d.ts}${d.source_seq.length ? ` (from user message seq ${d.source_seq.join(", ")})` : ""}`,
    `Decision: ${d.decision}`,
    `Why: ${d.why}`,
    ...(d.rejected.length ? [`Rejected: ${d.rejected.join("; ")}`] : []),
    ...(d.updated_ts ? [`Status changed by the user: ${d.updated_ts}${d.note ? ` (${d.note})` : ""}`] : []),
  ].join("\n");
}

/** The block a new worker's brief gets: every active decision, compact. Empty when there are none. */
export function decisionsBrief(all: readonly AgentLogEvent[], exportDoc: boolean): string {
  const list = decisionsFrom(all);
  const active = list.filter((d) => d.status === "active");
  if (!active.length && !(exportDoc && list.length)) return "";
  const lines: string[] = [];
  if (active.length) {
    lines.push(
      "Workspace decisions (the user's active choices; do not contradict them. If this task needs one changed, stop and say so in your summary):",
      ...active.map((d) => `- ${d.id} ${clip(d.title, 100)}: ${clip(d.decision, 240)} Why: ${clip(d.why, 200)}${d.rejected.length ? ` Rejected: ${clip(d.rejected.join("; "), 160)}.` : ""}`),
    );
  }
  if (exportDoc && list.length) {
    lines.push(
      "",
      "Decision log export: keep docs/decisions.md in this repo in step with the log. List each decision (id, title, decision, why, rejected) as Markdown, and mark retired ones as retired. Include that change in your PR."
      + (list.some((d) => d.status === "retired") ? ` Retired: ${list.filter((d) => d.status === "retired").map((d) => `${d.id} ${clip(d.title, 60)}`).join("; ")}.` : ""),
    );
  }
  return lines.join("\n");
}
