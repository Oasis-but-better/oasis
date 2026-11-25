// Session-log events. Source: docs/session-projection.md, docs/cadence-agent-session.jsonl,
// daemon/agent-loop.md, daemon/workers.md. Discriminated on `type`.
// Agent sessions and worker sessions both use `tool_call`, `tool_result` and `thinking`
// with different fields: pick the union by the session prefix (see guards.ts).

import type { ApprovalScope, Billing, DecisionStatus, Phase, Pushback, SessionId, Source, ThinkingVisibility, ToolKind, WorkerProvider } from "./common.ts";

/** Fields the store adds to every line. */
export interface Envelope {
  seq: number;
  ts: string;
  session: SessionId;
}

// ---- Shared ----

/** One case for every provider (docs/session-projection.md, "Thinking"). */
export interface ThinkingEvent {
  type: "thinking";
  visibility?: ThinkingVisibility;
  /** Present for `full` and `summary`. */
  text?: string;
  tokens?: number;
  duration_ms?: number;
  /** Id of a blob holding the provider's signed or encrypted copy. */
  replay?: string;
  /** Legacy field in the example log (character count only). */
  chars?: number;
}

// ---- Agent events ----

export interface UserMessageEvent {
  type: "user_message";
  source: Source;
  text: string;
  /** Attachment ids. */
  attachments?: string[];
}

export interface TurnStartedEvent {
  type: "turn_started";
  /** `oasis`: Oasis's own loop over a model API. A worker CLI id: a vendor runtime runs the turn (daemon/agent-loop.md, "Vendor lead"). */
  runtime: "oasis" | WorkerProvider;
  /** The model id; `default` when a vendor runs on its CLI's own default. */
  model: string;
  billing: Billing;
  context_tokens: number;
  /** Vendor runtime only: the vendor session this turn resumes. */
  vendor_session?: string;
}

export interface TurnEndedEvent {
  type: "turn_ended";
  tokens_in: number;
  tokens_out: number;
  cost?: number;
  /** Set when a crash recovery closed the turn. */
  interrupted?: boolean;
  /** Vendor runtime only: the vendor's session id after the turn. The next turn resumes it, also after a restart. */
  vendor_session?: string;
}

export interface TurnPausedEvent {
  type: "turn_paused";
  /** The id of the open ask, approval, plan or memory call. */
  waiting_for: string;
}

export interface AssistantTextEvent {
  type: "assistant_text";
  text: string;
}

export interface AgentToolCallEvent {
  type: "tool_call";
  call: string;
  tool: string;
  input: Record<string, unknown>;
}

export interface AgentToolResultEvent {
  type: "tool_result";
  call: string;
  ok: boolean;
  bytes?: number;
  preview?: string;
  /** The output's first lines (at most OUTPUT_CHARS), when it differs from `preview`; for the app's tool rows. */
  output?: string;
  /** Blob id of the full output. */
  spill?: string;
}

export interface UserAnswerEvent {
  type: "user_answer";
  /** The ask (or approval) id. */
  ask: string;
  pick?: number;
  text?: string;
  /** One entry per question for multi-question asks. */
  answers?: { question?: string; pick?: number; text?: string }[];
  skipped?: boolean;
  source: Source;
}

export interface UserActionEvent {
  type: "user_action";
  /** e.g. start_plan, merge_pr, close_pr, add_repo, remove_repo. */
  action: string;
  plan?: string;
  /** Oasis's PR id. */
  pr?: number;
  /** The PR's GitHub number, when it has one. */
  pr_number?: number;
  method?: string;
  repo?: string;
  source: Source;
}

export type CompactReason = "idle" | "size" | "manual" | "prune";

/**
 * Two tiers (daemon/agent-loop.md, "Compaction"). `reason: "prune"` is tier 1, no model call: old tool outputs and
 * thinking before `prune_before_seq` are stubbed or dropped when the request is built; `summary` is "". Any other
 * reason is tier 2: `summary` replaces every model event before `keep_from_seq` (absent in older logs: the last two
 * user turns were kept).
 */
export interface CompactedEvent {
  type: "compacted";
  reason: CompactReason;
  idle_minutes?: number;
  tokens_before: number;
  tokens_after: number;
  /** Markdown. Empty for a prune. */
  summary: string;
  /** Tier 2: seq of the first event kept verbatim. */
  keep_from_seq?: number;
  /** Tier 1: tool results and thinking with a lower seq are pruned. */
  prune_before_seq?: number;
  /** Tier 1: how many tool results were stubbed and thinking blocks dropped. */
  pruned_results?: number;
  pruned_thinking?: number;
  /** Tier 2: the model that wrote the summary, when it is not the lead's. */
  summary_model?: string;
}

/** One entry of the workspace decision log, written by the lead with `oasis.record_decision`. */
export interface DecisionEvent {
  type: "decision";
  /** Per workspace: `d1`, `d2`, ... */
  id: string;
  workspace: string;
  title: string;
  decision: string;
  why: string;
  rejected?: string[];
  /** Seq of the user messages in this session the decision came from. */
  source_seq?: number[];
}

/** The user retired or restored a decision (`decision.update`). Only the user writes this; history is kept. */
export interface DecisionUpdatedEvent {
  type: "decision_updated";
  id: string;
  status: DecisionStatus;
  note?: string;
  source: Source;
}

/** The lead asked the user to fill environment values (`oasis.env_request`). Names only. */
export interface EnvRequestedEvent {
  type: "env_requested";
  names: string[];
  note: string;
}

/** A value went into the vault (`env.set`). Never the value. */
export interface EnvValueSetEvent {
  type: "env_value_set";
  name: string;
  by: "app" | "mac";
}

export interface EnvValueRemovedEvent {
  type: "env_value_removed";
  name: string;
}

/** Live state appended before each request (daemon/agent-loop.md). */
export interface ContextEvent {
  type: "context";
  tasks: { id: number; title: string; status: string }[];
  prs: { id: number; number?: number; task: number; state: string }[];
  plan?: { id: string; version: number } | null;
  plan_limits: { provider: WorkerProvider; used?: number; resets_at?: string }[];
  /** Open asks, approvals and memory proposals, by call id. */
  pending: { asks: string[]; approvals: string[]; memory: string[] };
  /** Pushback level the system prompt of this request was built with. */
  pushback?: Pushback;
  /** Vendor runtime only: blob id of the exact text sent to the vendor with this state (the new messages, and the prompt on a new session). */
  vendor_input?: string;
}

export interface WorkerReportEvent {
  type: "worker_report";
  tasks: number[];
}

/** Typed `input` for each `oasis.*` tool call. Tool names are the `tool` field of `tool_call`. */
export interface OasisToolInputs {
  "oasis.ask_user": {
    id: string;
    /** 1 to 3. */
    questions?: { question: string; options: string[]; multi?: boolean }[];
    /** Legacy form in the example log: read as one question. */
    question?: string;
    options?: string[];
  };
  "oasis.propose_plan": {
    id: string;
    tasks: {
      title: string;
      repo: string;
      criteria: string[];
      check?: string;
      evidence?: string;
    }[];
  };
  "oasis.request_approval": { id: string; task: number; command: string; reason?: string; tries?: number };
  "oasis.propose_memory": { id: string; note: string; reason: string };
  /** Propose `.oasis/env.yml` for one repo. `manifest` is the YAML text, names only. */
  "oasis.env_propose": { id: string; repo: string; manifest: string };
  "oasis.env_request": { id: string; names: string[]; note: string };
  "oasis.env_status": Record<string, never>;
  "oasis.start_worker": { task: number; title: string; repo: string; branch: string; provider: WorkerProvider; model?: string };
  "oasis.message_worker": { task: number; brief_add?: string; criteria_add?: string[] };
  "oasis.stop_worker": { task: number };
  "oasis.handoff": { task: number; to: WorkerProvider; note?: string };
  "oasis.run_check": { task: number };
  "oasis.merge_pr": { pr: number; method?: string; delete_branch?: boolean };
  "oasis.read_evidence": { pr: number };
  "oasis.list_tasks": Record<string, never>;
  "oasis.read_task": { task: number };
  "oasis.list_prs": Record<string, never>;
  "oasis.set_check": { repo: string; command?: string };
  "oasis.search_history": { query: string; limit?: number };
  "oasis.record_decision": { title: string; decision: string; why: string; rejected?: string[]; source_seq?: number[] };
  "oasis.read_decision": { id: string };
}

export type OasisToolName = keyof OasisToolInputs;

export const OASIS_TOOL_NAMES = [
  "oasis.ask_user",
  "oasis.propose_plan",
  "oasis.request_approval",
  "oasis.propose_memory",
  "oasis.env_propose",
  "oasis.env_request",
  "oasis.env_status",
  "oasis.start_worker",
  "oasis.message_worker",
  "oasis.stop_worker",
  "oasis.handoff",
  "oasis.run_check",
  "oasis.merge_pr",
  "oasis.read_evidence",
  "oasis.list_tasks",
  "oasis.read_task",
  "oasis.list_prs",
  "oasis.set_check",
  "oasis.search_history",
  "oasis.record_decision",
  "oasis.read_decision",
] as const satisfies readonly OasisToolName[];

export type AgentEvent =
  | UserMessageEvent
  | TurnStartedEvent
  | TurnEndedEvent
  | TurnPausedEvent
  | ThinkingEvent
  | AssistantTextEvent
  | AgentToolCallEvent
  | AgentToolResultEvent
  | UserAnswerEvent
  | UserActionEvent
  | CompactedEvent
  | DecisionEvent
  | DecisionUpdatedEvent
  | EnvRequestedEvent
  | EnvValueSetEvent
  | EnvValueRemovedEvent
  | ContextEvent
  | WorkerReportEvent
  /** The lead's provider call failed after its retries; the turn stopped (daemon/agent-loop.md, "Failures"). */
  | ErrorEvent;

// ---- Worker events ----

export interface WorkerMessageEvent {
  type: "message";
  role: "assistant" | "user";
  text: string;
  /** A user message sent into the running turn (`task.steer`), not as a new turn. */
  steer?: boolean;
}

export interface WorkerToolCallEvent {
  type: "tool_call";
  kind: ToolKind;
  target: string;
  vendor_tool: string;
  call?: string;
}

export interface WorkerToolResultEvent {
  type: "tool_result";
  ok: boolean;
  summary: string;
  /** Truncated; the full copy is the blob in `spill`. */
  output?: string;
  spill?: string;
  call?: string;
}

export interface CheckEvent {
  type: "check";
  command: string;
  ok: boolean;
  summary: string;
  output?: string;
}

export interface PhaseEvent {
  type: "phase";
  phase: Phase;
  summary: string;
  provider?: WorkerProvider;
}

export interface UsageEvent {
  type: "usage";
  tokens_in: number;
  tokens_out: number;
  limit_state?: string;
}

export interface ErrorEvent {
  type: "error";
  code: string;
  resets_at?: string;
  message?: string;
  /** Lead only: the stopped turn runs again by itself at this time (a usage limit with a known reset). */
  resume_at?: string;
  /** Lead only: `provider/model` the lead switched to instead of waiting (setting `lead_fallback_model`). */
  fallback_model?: string;
}

export interface ApprovalNeededEvent {
  type: "approval_needed";
  call: string;
  command: string;
  reason?: string;
  tried?: string[];
}

export interface PrOpenedEvent {
  type: "pr_opened";
  pr: number;
  repo: string;
  branch: string;
  files: number;
  check: string;
  touches_ui?: boolean;
}

export interface PrUpdatedEvent {
  type: "pr_updated";
  pr: number;
  summary: string;
}

export interface ProviderErrorEvent {
  type: "provider_error";
  provider: WorkerProvider;
  code: string;
  resets_at?: string;
  branch_saved: boolean;
}

export interface RetryEvent {
  type: "retry";
  attempt: number;
}

export interface EvidenceEvent {
  type: "evidence";
  kind: "screenshot" | "recording" | "log";
  caption: string;
  seconds?: number;
  /** Blob id of the file: a JPEG at most 1200 px on the long side for a screenshot. */
  file?: string;
  /** File name in `.oasis-pr/`. */
  name?: string;
  /** Hash of the description it came with. A newer description replaces the older batch. */
  batch?: string;
}

/** The vendor asked permission mid-turn and the worker is paused on it (permission mode `approval-required` or `auto-edits`). */
export interface ApprovalRequestEvent {
  type: "approval_request";
  request: string;
  kind: "command" | "edit" | "permission" | "tool";
  title: string;
  reason?: string;
  scopes: ApprovalScope[];
}

/** How a runtime request was answered. `source: "policy"` = the task's permission mode answered it, not the user. */
export interface ApprovalAnswerEvent {
  type: "approval_answer";
  request: string;
  decision: "approve" | "deny";
  scope?: ApprovalScope;
  note?: string;
  source?: string;
}

/** The user ended the worker's turn (`task.interrupt`). The vendor session stays open. */
export interface InterruptedEvent {
  type: "interrupted";
  source?: string;
}

/** After each worker run: the worktree's state kept as a hidden commit (`refs/oasis/task-<N>/run-<M>`). */
export interface CheckpointEvent {
  type: "checkpoint";
  run: number;
  ref: string;
  commit: string;
  /** Branch HEAD when it was taken. */
  parent: string;
  /** The vendor's session id after the run, when known. A restart resumes it after a usage limit. */
  session?: string;
}

/** The user put the worktree back to a checkpoint (`task.revert`). `saved` holds the state from before. */
export interface RevertedEvent {
  type: "reverted";
  run: number;
  ref: string;
  saved: string;
  source?: string;
}

export type WorkerEvent =
  | WorkerMessageEvent
  | ThinkingEvent
  | WorkerToolCallEvent
  | WorkerToolResultEvent
  | CheckEvent
  | PhaseEvent
  | UsageEvent
  | ErrorEvent
  | ApprovalNeededEvent
  | PrOpenedEvent
  | PrUpdatedEvent
  | ProviderErrorEvent
  | RetryEvent
  | EvidenceEvent
  | CheckpointEvent
  | RevertedEvent
  | ApprovalRequestEvent
  | ApprovalAnswerEvent
  | InterruptedEvent;

// ---- Log lines ----

type WithEnvelope<T> = T extends unknown ? Envelope & T : never;

export type AgentLogEvent = WithEnvelope<AgentEvent>;
export type WorkerLogEvent = WithEnvelope<WorkerEvent>;
export type LogEvent = AgentLogEvent | WorkerLogEvent;

/** What callers pass to `appendEvent`: a log line without the fields the store adds. */
export type EventBody = AgentEvent | WorkerEvent;

export const AGENT_EVENT_TYPES = [
  "user_message", "turn_started", "turn_ended", "turn_paused", "thinking", "assistant_text",
  "tool_call", "tool_result", "user_answer", "user_action", "compacted", "decision", "decision_updated", "context", "worker_report", "error",
  "env_requested", "env_value_set", "env_value_removed",
] as const satisfies readonly AgentEvent["type"][];

export const WORKER_EVENT_TYPES = [
  "message", "thinking", "tool_call", "tool_result", "check", "phase", "usage", "error",
  "approval_needed", "pr_opened", "pr_updated", "provider_error", "retry", "evidence", "checkpoint", "reverted",
  "approval_request", "approval_answer", "interrupted",
] as const satisfies readonly WorkerEvent["type"][];
