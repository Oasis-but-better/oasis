// Shared inbox helpers for the TUI: agent names, which agents a workspace allows, durations.

import { INBOX_AGENTS, type InboxAgent, type Workspace } from "../contract/index.ts";
import type { DaemonClient } from "./client.ts";

export const agentName = (a: InboxAgent): string => (a === "claude-code" ? "Claude" : "Antigravity");

/** An explicit switch wins; a missing one means enabled when that CLI is installed. */
export function agentEnabled(client: DaemonClient, ws: Workspace, a: InboxAgent): boolean {
  const flag = ws.agents?.[a]?.enabled;
  if (flag !== undefined) return flag;
  return client.state.workerClis.some((c) => c.provider === a && c.installed);
}

export const enabledAgents = (client: DaemonClient, ws: Workspace): InboxAgent[] => INBOX_AGENTS.filter((a) => agentEnabled(client, ws, a));

export function workedText(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 1) return "under 1 min";
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export const firstLine = (s: string): string => s.split("\n").find((l) => l.trim() !== "")?.trim() ?? "";
