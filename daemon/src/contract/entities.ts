// State entities carried by `snapshot` and `state` frames (docs/protocol.md).
// Shapes are provisional where the docs only name the entity; they follow ios/Sources/Model.swift.

import type { Billing, MergeMethod, Pushback, TaskStatus, WorkerProvider } from "./common.ts";

export interface Machine {
  id: string;
  name: string;
  /** Tailscale MagicDNS name. */
  host?: string;
  /** Hardware model, e.g. "Mac mini". */
  model?: string;
  version: string;
}

export interface Repo {
  /** "owner/name". */
  id: string;
  workspace: string;
  /** Path on the Mac. */
  path: string;
  /** null = "Not set". */
  check: string | null;
  default_branch: string;
}

export interface Workspace {
  id: string;
  name: string;
  folder: string;
  repos: Repo[];
  memory: string[];
  agent_provider: string;
  /** The lead's model id within `agent_provider`. Absent = the provider's default. */
  agent_model?: string;
  worker_provider: WorkerProvider;
  /** The lead's context limit in tokens. Absent = the model's full window. */
  context_limit?: number;
  archived: boolean;
  /** True when Oasis made the folder (clone or new repo): only then may delete remove it. Never inferred from the path. */
  managed?: boolean;
  /** Id of the open ask, if the agent is paused on one. */
  pending_ask?: string | null;
}

export interface Criterion {
  text: string;
  done: boolean;
}

export interface Task {
  id: number;
  workspace: string;
  repo?: string;
  title: string;
  branch: string;
  check_command: string;
  status: TaskStatus;
  turn: number;
  criteria: Criterion[];
  provider: WorkerProvider;
}

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  /** Only on request (`pr.diff`). */
  diff?: string[];
}

export interface PullRequest {
  id: number;
  workspace: string;
  task: number;
  repo?: string;
  /** GitHub's PR number in `repo`. Falls back to `id` when absent. */
  number?: number;
  title: string;
  branch: string;
  summary: string;
  oasis_check: string;
  files: FileChange[];
  state: "open" | "merged" | "closed";
  touches_ui: boolean;
}

export interface PlanTask {
  title: string;
  repo: string;
  criteria: string[];
  check?: string;
  evidence?: string;
}

export interface Plan {
  id: string;
  workspace: string;
  version: number;
  tasks: PlanTask[];
  started: boolean;
}

export interface PlanLimitWindow {
  /** "5h", "weekly", "30d", ... */
  window: string;
  /** Share used, 0 to 1. */
  used: number;
  resets_at: string;
}

export interface PlanLimit {
  provider: WorkerProvider;
  /** e.g. "Gemini Models" for Antigravity groups. */
  group?: string;
  windows: PlanLimitWindow[];
  /** When the daemon read it. */
  read_at: string;
}

export interface UsageSummary {
  billing: Billing;
  balance?: { amount: number; currency: string; read_at: string };
  cost_today: number;
  cost_7d_avg: number;
  tokens_today: number;
  /** Input and output tokens since local midnight; the app derives the in:out ratio. */
  tokens_in_today: number;
  tokens_out_today: number;
  cache_hit_ratio: number;
}

/** Status of one provider's API key on the Mac. The key itself never leaves it. */
export interface ApiKeyStatus {
  set: boolean;
  updated_at?: string;
}

export interface Settings {
  pushback: Pushback;
  agent_provider: string;
  /** The lead's model id within `agent_provider`. Absent = the provider's default. */
  agent_model?: string;
  worker_provider: WorkerProvider;
  auto_rebase: boolean;
  max_workers: number;
  /** Lets the lead merge PRs itself. Off by default: a merge to main may deploy. */
  lead_can_merge?: boolean;
  /** Key status per provider id, set by `apikey.set` and `apikey.remove`. Balance is in `usage.balance`. */
  api_keys?: Record<string, ApiKeyStatus>;
  context_limit?: number;
  merge_method?: MergeMethod;
}

/** Entities a `state` frame can upsert. */
export interface EntityMap {
  workspace: Workspace;
  task: Task;
  pr: PullRequest;
  plan: Plan;
  plan_limit: PlanLimit;
  setting: unknown;
  /** Replies to `pr.diff`, `task.transcript`, `evidence.get`. */
  pr_diff: { pr: number; files: FileChange[] };
  transcript: { task: number; events: unknown[] };
  evidence: { pr: number; items: unknown[] };
}

export type EntityName = keyof EntityMap;

export const ENTITY_NAMES = [
  "workspace", "task", "pr", "plan", "plan_limit", "setting", "pr_diff", "transcript", "evidence",
] as const satisfies readonly EntityName[];
