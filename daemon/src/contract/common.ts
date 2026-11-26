// Shared scalar types. Source: docs/session-projection.md, docs/protocol.md, daemon/workers.md.

export type Billing = "api" | "subscription";

/** Worker vendors. The session log uses "claude-code" (docs/cadence-agent-session.jsonl). */
export type WorkerProvider = "claude-code" | "codex" | "antigravity" | "kimi";

export const WORKER_PROVIDERS = ["claude-code", "codex", "antigravity", "kimi"] as const satisfies readonly WorkerProvider[];

/**
 * The vendors this build turns on (daemon/workers.md, "Turned-off vendors"). The others keep their code and contract
 * names but are not probed, run or offered. Support comes back one vendor at a time by adding it here.
 */
export const ACTIVE_PROVIDERS: readonly WorkerProvider[] = ["claude-code", "antigravity"];
export const isActiveProvider = (p: string): p is WorkerProvider => (ACTIVE_PROVIDERS as readonly string[]).includes(p);

/**
 * How much a worker may do without asking (daemon/workers.md, "Permission modes"). `auto` is the default and
 * never asks the phone; `approval-required` and `auto-edits` send the vendor's own permission requests to the app.
 */
export type PermissionMode = "approval-required" | "auto-edits" | "auto" | "full";

export const PERMISSION_MODES = ["approval-required", "auto-edits", "auto", "full"] as const satisfies readonly PermissionMode[];

/** How far a `task.approve` reaches: this one call, the rest of the vendor session, or the vendor's standing rule. */
export type ApprovalScope = "once" | "session" | "always";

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
  /** A usage limit stopped the run; the scheduler restarts it at `resume_at` (the provider's reset). */
  | { kind: "waitingLimit"; resume_at: string }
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
  "waitingLimit",
  "prReady",
  "changesRequested",
  "merged",
  "stopped",
] as const satisfies readonly TaskStatus["kind"][];
