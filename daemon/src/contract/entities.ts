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
  /** The model each worker CLI runs on by default, by provider. Absent = no flag: the CLI's own default. */
  worker_models?: Partial<Record<WorkerProvider, string>>;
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
  /** The model the worker ran with (`--model`). Absent = the CLI's default. */
  model?: string;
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
  /** Branch the PR merges into. */
  base?: string;
  /** The PR on GitHub; absent for a local repo. */
  url?: string;
  /** The description the worker wrote (`.oasis-pr/body.md`), Markdown. Its images are `evidence` events. */
  body?: string;
  /** GitHub's check runs on the head commit, from the sync. Absent when the repo has none. */
  checks?: "passing" | "failing" | "pending";
  /** GitHub's review decision, from the sync. */
  review?: "approved" | "changes_requested" | "review_required";
}

// ---- Repos tab: GitHub as the app sees it (replies to `repo.overview`, `repo.prs`, `pr.view`) ----

/** One PR on GitHub, from any author. `oasis_pr` / `oasis_task` are set when an Oasis task opened it. */
export interface GhPrRow {
  number: number;
  title: string;
  author: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  branch: string;
  updated_at: string;
  checks?: "passing" | "failing" | "pending";
  review?: "approved" | "changes_requested" | "review_required";
  url: string;
  oasis_pr?: number;
  oasis_task?: number;
}

export interface RepoStatus {
  /** Current branch of the checkout; "HEAD" when detached. */
  branch: string;
  upstream?: string;
  /** Commits ahead of / behind the upstream. */
  ahead: number;
  behind: number;
  clean: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicted: number;
}

export interface RepoBranch {
  name: string;
  sha: string;
  subject: string;
  date: string;
  /** Commits on the branch not on the default branch, and the reverse. */
  ahead: number;
  behind: number;
  presence: "both" | "local" | "remote";
  is_default: boolean;
  /** Checked out in the repo folder. */
  current: boolean;
  pr?: number;
  oasis_pr?: number;
  oasis_task?: number;
}

export interface RepoCommit {
  sha: string;
  subject: string;
  author: string;
  date: string;
}

export interface RepoOverview {
  workspace: string;
  repo: string;
  default_branch: string;
  /** False for a repo with no GitHub remote: only status, branches and commits are filled. */
  github: boolean;
  /** Why the GitHub part is empty (offline, signed out). */
  github_error?: string;
  url?: string;
  status: RepoStatus;
  /** The newest open PRs from every author. */
  prs: GhPrRow[];
  counts?: { open: number; merged: number; closed: number };
  branches: RepoBranch[];
  /** Newest first, on `commits_from`. */
  commits: RepoCommit[];
  commits_from: string;
  /** The local default branch is this many commits behind `origin/<default>`. */
  default_behind: number;
  read_at: string;
}

export interface RepoPrPage {
  workspace: string;
  repo: string;
  state: "open" | "merged" | "closed";
  prs: GhPrRow[];
  /** Pass back as `cursor` for the next page; absent on the last page. */
  next_cursor?: string;
  read_at: string;
}

export interface GhPrDetail extends GhPrRow {
  workspace: string;
  repo: string;
  base: string;
  body: string;
  created_at: string;
  additions: number;
  deletions: number;
  files: { path: string; added: number; removed: number }[];
  check_runs: { name: string; result: "passing" | "failing" | "pending"; url?: string }[];
  reviews: { author: string; state: "approved" | "changes_requested" | "commented" | "dismissed" | "pending"; at?: string }[];
  read_at: string;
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
  /** When the user started it. `oasis.start_worker` reads the most recently started plan. */
  started_at?: string;
  /** The user's model choice at `plan.start`. Applies to tasks run by the workspace's default worker CLI. */
  worker_model?: string;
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

/** APNs status the app sees. Never a key, a key id or a team id. */
export interface PushStatus {
  /** A key and its ids are stored on the Mac. */
  configured: boolean;
  enabled: boolean;
  sandbox: boolean;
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
  /** The Mac-wide default worker model per CLI. A workspace default wins; absent = the CLI's own default. */
  worker_models?: Partial<Record<WorkerProvider, string>>;
  merge_method?: MergeMethod;
  /** After a merge, remove the task's worktree and its branch (local and on GitHub). Absent = on. */
  delete_branch?: boolean;
  /** Send push notifications when no app is connected. Default off. */
  push_enabled?: boolean;
  /** Tier 1 (prune) share of the context limit. Absent = 0.5. */
  compact_prune_ratio?: number;
  /** Tier 2 (rolling summary) share. Absent = 0.8. */
  compact_summary_ratio?: number;
  /** User turns kept verbatim. Absent = 10. */
  compact_keep_turns?: number;
  /** `provider/model` that writes summaries. Absent = the lead's own model. */
  compact_model?: string;
  /** Workers keep `docs/decisions.md` in their PRs. Absent = off. */
  decisions_export?: boolean;
  /** Written by the daemon (`push.configure`, `settings.update`); status only. */
  push?: PushStatus;
}

/** One model the lead can run on, from pi-ai's catalog. */
export interface LeadCatalogModel {
  id: string;
  name: string;
  /** The model's full context window in tokens. */
  window: number;
}

/**
 * A provider the lead can run on, with its models. `billing` is `subscription` when the stored credential is a
 * sign-in (OAuth), else `api`. `ready` is true when a key or sign-in is stored on the Mac.
 */
export interface LeadCatalogProvider {
  id: string;
  name: string;
  billing: Billing;
  ready: boolean;
  models: LeadCatalogModel[];
}

/** A worker CLI as this Mac really has it, read from the CLI (daemon/src/daemon/workerStatus.ts). */
/** One model a worker CLI can run on. `id` is what the CLI's model flag takes. */
export interface WorkerModel {
  id: string;
  name: string;
}

export interface WorkerCliStatus {
  provider: WorkerProvider;
  installed: boolean;
  version?: string;
  signed_in: boolean;
  /** How it is signed in: "Claude account", "ChatGPT account", "Google account" or "API key". */
  account?: string;
  /** The plan the vendor reports ("Pro", "Free"). Absent when the CLI does not say. */
  plan?: string;
  /** What to do on the Mac when it is missing or signed out. */
  hint?: string;
  /** Models the CLI can run on, from the CLI itself where it can list them. "Default" (no flag) is always the app's own first option. */
  models?: WorkerModel[];
  /** The model the CLI uses when given no flag, when it says so. */
  current_model?: string;
  checked_at: string;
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
  /** The lead's provider and model choices, id `global`. Sent again when a key or sign-in changes. */
  lead_catalog: { providers: LeadCatalogProvider[] };
  /** One worker CLI's status, id = its provider. */
  worker_cli: WorkerCliStatus;
  /** Replies to `repo.overview` (id `<workspace>|<repo>`), `repo.prs` (id `<workspace>|<repo>|<state>|<cursor or 0>`) and `pr.view` (id `<workspace>|<repo>|<number>`). */
  repo_overview: RepoOverview;
  repo_prs: RepoPrPage;
  gh_pr: GhPrDetail;
}

export type EntityName = keyof EntityMap;

export const ENTITY_NAMES = [
  "workspace", "task", "pr", "plan", "plan_limit", "setting", "pr_diff", "transcript", "evidence", "lead_catalog", "worker_cli", "repo_overview", "repo_prs", "gh_pr",
] as const satisfies readonly EntityName[];
