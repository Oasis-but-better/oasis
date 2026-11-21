// Session-log events. Source: docs/session-projection.md, docs/cadence-agent-session.jsonl,
// daemon/agent-loop.md, daemon/workers.md. Discriminated on `type`.
// Agent sessions and worker sessions both use `tool_call`, `tool_result` and `thinking`
// with different fields: pick the union by the session prefix (see guards.ts).

import type { Billing, Phase, Pushback, SessionId, Source, ThinkingVisibility, ToolKind, WorkerProvider } from "./common.ts";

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
  runtime: "oasis";
  model: string;
  billing: Billing;
  context_tokens: number;
}

export interface TurnEndedEvent {
  type: "turn_ended";
  tokens_in: number;
  tokens_out: number;
  cost?: number;
  /** Set when a crash recovery closed the turn. */
  interrupted?: boolean;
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
  pr?: number;
  method?: string;
  repo?: string;
  source: Source;
}

export interface CompactedEvent {
  type: "compacted";
  reason: "idle" | "size" | "manual";
  idle_minutes?: number;
  tokens_before: number;
  tokens_after: number;
  /** Markdown. */
  summary: string;
}

/** Live state appended before each request (daemon/agent-loop.md). */
export interface ContextEvent {
  type: "context";
  tasks: { id: number; title: string; status: string }[];
  prs: { id: number; task: number; state: string }[];
  plan?: { id: string; version: number } | null;
  plan_limits: { provider: WorkerProvider; used?: number; resets_at?: string }[];
  /** Open asks, approvals and memory proposals, by call id. */
  pending: { asks: string[]; approvals: string[]; memory: string[] };
  /** Pushback level the system prompt of this request was built with. */
  pushback?: Pushback;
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
  "oasis.start_worker": { task: number; title: string; repo: string; branch: string; provider: WorkerProvider };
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
}

export type OasisToolName = keyof OasisToolInputs;

export const OASIS_TOOL_NAMES = [
  "oasis.ask_user",
  "oasis.propose_plan",
  "oasis.request_approval",
  "oasis.propose_memory",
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
  | ContextEvent
  | WorkerReportEvent
  /** The lead's provider call failed after its retries; the turn stopped (daemon/agent-loop.md, "Failures"). */
  | ErrorEvent;

// ---- Worker events ----

export interface WorkerMessageEvent {
  type: "message";
  role: "assistant" | "user";
  text: string;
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
  /** Blob id of the file. */
  file?: string;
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
  | EvidenceEvent;

// ---- Log lines ----

type WithEnvelope<T> = T extends unknown ? Envelope & T : never;

export type AgentLogEvent = WithEnvelope<AgentEvent>;
export type WorkerLogEvent = WithEnvelope<WorkerEvent>;
export type LogEvent = AgentLogEvent | WorkerLogEvent;

/** What callers pass to `appendEvent`: a log line without the fields the store adds. */
export type EventBody = AgentEvent | WorkerEvent;

export const AGENT_EVENT_TYPES = [
  "user_message", "turn_started", "turn_ended", "turn_paused", "thinking", "assistant_text",
  "tool_call", "tool_result", "user_answer", "user_action", "compacted", "context", "worker_report", "error",
] as const satisfies readonly AgentEvent["type"][];

export const WORKER_EVENT_TYPES = [
  "message", "thinking", "tool_call", "tool_result", "check", "phase", "usage", "error",
  "approval_needed", "pr_opened", "pr_updated", "provider_error", "retry", "evidence",
] as const satisfies readonly WorkerEvent["type"][];
