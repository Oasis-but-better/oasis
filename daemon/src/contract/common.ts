// Shared scalar types. Source: docs/session-projection.md, docs/protocol.md, daemon/workers.md.

export type Billing = "api" | "subscription";

/** Worker vendors. The session log uses "claude-code" (docs/cadence-agent-session.jsonl). */
export type WorkerProvider = "claude-code" | "codex" | "antigravity";

export type MergeMethod = "squash" | "merge" | "rebase";

export type Phase = "plan" | "build" | "check" | "pr";

export type DecisionStatus = "active" | "retired";

export type Pushback = "gentle" | "balanced" | "firm";

/** Where a user-originated event came from: "ios", "tui" (the terminal UI), or a qualified form like "ios:pr_review". */
export type Source = string;

/** `agent:<workspace>` or `worker:<task>`. */
export type SessionId = `agent:${string}` | `worker:${string}`;

export type ThinkingVisibility = "full" | "summary" | "hidden" | "none";

export type ToolKind = "read" | "edit" | "bash" | "search" | "web" | "other";

/** Task statuses, matching ios/Sources/Model.swift and daemon/workers.md. */
export type TaskStatus =
  | { kind: "queued" }
  | { kind: "running"; phase: Phase }
  | { kind: "retrying"; attempt: number }
  | { kind: "stuck"; reason: string }
  | { kind: "waiting"; command: string }
  | { kind: "prReady"; pr: number }
  | { kind: "changesRequested"; pr: number }
  | { kind: "merged"; pr: number }
  | { kind: "stopped" };

export const TASK_STATUS_KINDS = [
  "queued",
  "running",
  "retrying",
  "stuck",
  "waiting",
  "prReady",
  "changesRequested",
  "merged",
  "stopped",
] as const satisfies readonly TaskStatus["kind"][];
