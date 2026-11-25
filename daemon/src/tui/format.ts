// One-line text for tasks and log events. Pure.

import type { LogEvent, PullRequest, Task, TaskStatus } from "../contract/index.ts";

/** Oasis PR ids are not GitHub numbers: show the GitHub number, or "branch" for a repo with no remote. */
function prLabel(id: number, prs?: PullRequest[]): string {
  const p = prs?.find((x) => x.id === id);
  if (!p) return `PR ${id}`;
  return p.number !== undefined ? `PR #${p.number}` : `branch ${p.branch}`;
}

export function statusText(s: TaskStatus, prs?: PullRequest[]): string {
  switch (s.kind) {
    case "running": return `running (${s.phase})`;
    case "retrying": return `retrying (attempt ${s.attempt})`;
    case "stuck": return `stuck: ${s.reason}`;
    case "waiting": return `waiting for approval: ${s.command}`;
    case "waitingLimit": return `waiting for usage limit (resumes ${s.resume_at})`;
    case "prReady": return `${prLabel(s.pr, prs)} ready`;
    case "changesRequested": return `changes requested on ${prLabel(s.pr, prs)}`;
    case "merged": return `merged (${prLabel(s.pr, prs)})`;
    case "queued": return "queued";
    case "stopped": return "stopped";
  }
}

export const taskLine = (t: Task, prs?: PullRequest[]): string => `#${t.id} ${t.title} · ${t.provider} · ${statusText(t.status, prs)}`;

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
};

/** What a log event says, in about 100 characters. */
export function eventText(e: LogEvent): string {
  const a = e as unknown as Record<string, unknown>;
  switch (e.type) {
    case "user_message":
    case "assistant_text":
    case "message":
      return `${e.type === "message" ? e.role : e.type === "user_message" ? "user" : "lead"}: ${clip(String(a.text ?? ""), 100)}`;
    case "tool_call":
      return `tool ${String(a.tool ?? a.vendor_tool ?? "")} ${clip(JSON.stringify(a.input ?? a.target ?? ""), 80)}`;
    case "tool_result":
      return `result ${a.ok === false ? "failed" : "ok"} ${clip(String(a.preview ?? a.summary ?? ""), 80)}`;
    case "phase":
      return `phase ${String(a.phase ?? "")}${a.summary ? ` · ${String(a.summary)}` : ""}`;
    case "thinking":
      return `thinking: ${clip(String(a.text ?? ""), 100)}`;
    case "error":
      return `error ${String(a.code)} ${clip(String(a.message ?? ""), 80)}`;
    default:
      return `${e.type} ${clip(JSON.stringify(Object.fromEntries(Object.entries(a).filter(([k]) => !["seq", "ts", "session", "type"].includes(k)))), 80)}`;
  }
}

export const eventLine = (e: LogEvent): string => `${e.ts.slice(11, 19)} ${e.session.padEnd(10).slice(0, 16)} ${eventText(e)}`;
