// What the runner needs from an agent CLI: how to start one turn, and how to read its output lines.

import type { InboxAgent } from "../contract/index.ts";

/** How the agent reaches the daemon: an MCP stdio server the agent starts itself. */
export interface McpLaunch {
  command: string;
  args: string[];
  /** OASIS_URL, OASIS_TOKEN, OASIS_RUN, OASIS_OUT_DIR. Written to a 0600 file, never to argv. */
  env: Record<string, string>;
}

export interface Turn {
  /** The program to run, already resolved (never a shell function). */
  bin: string;
  /** What the owner said, with the thread transcript when the session starts fresh. */
  prompt: string;
  /** The rules of the job (see brief.ts). Claude gets them as a system prompt; Antigravity gets them in front of the prompt. */
  rules: string;
  /** Vendor session id to resume; undefined starts a fresh one. */
  session?: string | undefined;
  cwd: string;
  runId: string;
  outDir: string;
  /** Present when the owner's prompt carried attachments: copied here so the agent can read them. */
  attachmentsDir?: string;
  /** Where this run's MCP config lives (0600). */
  mcpConfigPath: string;
  mcp: McpLaunch;
}

export interface Invocation {
  file: string;
  args: string[];
  env: Record<string, string>;
  stdin: "ignore";
}

export type AgentEvent =
  | { kind: "session_id"; id: string }
  | { kind: "activity"; text: string }
  | { kind: "result"; text: string; is_error: boolean }
  | { kind: "denial"; tool: string }
  | { kind: "limit"; message?: string }
  | { kind: "error"; message: string };

export interface Adapter {
  readonly name: InboxAgent;
  /** "Claude", "Antigravity": used in notes. */
  readonly label: string;
  argv(turn: Turn): Invocation;
  /** Before the process starts: setup an agent needs once (it may throw; the run then fails with a note). */
  prepare?(turn: Turn): Promise<void>;
  /** One stdout line. Lines that are not JSON or not known give no events. */
  parse(line: string, cwd?: string, home?: string): AgentEvent[];
  /** One stderr line, for agents that report denials there. */
  parseStderr?(line: string): AgentEvent[];
  /** The command the owner can paste to continue the session by hand. */
  resumeCommand?(session: string, cwd: string): string;
}

export function parseJson(line: string): Record<string, unknown> | undefined {
  const t = line.trim();
  if (!t.startsWith("{")) return undefined;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
