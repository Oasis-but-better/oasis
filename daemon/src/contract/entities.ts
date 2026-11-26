// State entities carried by `snapshot` and `state` frames (docs/protocol.md).
// Shapes are provisional where the docs only name the entity; they follow ios/Sources/Model.swift.

import type { ApprovalScope, Billing, MergeMethod, PermissionMode, Pushback, TaskStatus, WorkerProvider } from "./common.ts";

export interface Machine {
  id: string;
  name: string;
  /** Tailscale MagicDNS name. */
  host?: string;
  /** Hardware model, e.g. "Mac mini". */
  model?: string;
  version: string;
  /** When this daemon started (ISO time), for "up 3 days". */
  started_at?: string;
  /** The tailnet's domain, such as `tail1234.ts.net`, when Tailscale is running on this Mac. */
  tailnet?: string;
  /** `false` while agents and workers are off (machine manager only). Absent = on (an older daemon). */
  agents?: boolean;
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
  /** The playbook the worker follows (daemon/playbooks.md). Absent on tasks from before playbooks. */
  playbook?: string;
  /** The model the worker ran with (`--model`). Absent = the CLI's default. */
  model?: string;
  /** What the worker may do without asking. Absent = `auto`. */
  permission?: PermissionMode;
  /** A live runtime request waiting on the user (status `waiting`); answered with `task.approve` / `task.deny`. */
  request?: TaskRequest;
}

/** A vendor permission request the worker is paused on (the `approval_request` event, as state). */
export interface TaskRequest {
  id: string;
  /** `command` (a shell command), `edit` (file changes), `permission` (wider access), `tool` (another tool call). */
  kind: "command" | "edit" | "permission" | "tool";
  /** One line for the card: the command, the files, or the tool. */
  title: string;
  reason?: string;
  /** The scopes this vendor can grant; `once` is always there. */
  scopes: ApprovalScope[];
  asked_at: string;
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
  /** The playbook the worker follows (daemon/playbooks.md): a playbook folder name in `~/.agents/skills` (agent-kit repo). Absent = `feature`. */
  playbook?: string;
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
  /** The permission mode the user picked at `plan.start` for this plan's tasks. Absent = `auto`. */
  worker_permission?: PermissionMode;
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
  /** The vendor plan's display name: "Max 20x", "Max 5x", "Pro", "AI Pro", "AI Ultra", "Plus", "Free". Absent = unknown. */
  plan?: string;
  /** The account's email, when known. */
  account?: string;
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
  /** Input tokens served from the provider's cache since local midnight. `tokens_in_today` minus this and the writes is the fresh input. */
  tokens_cache_read_today: number;
  /** Input tokens written to the provider's cache since local midnight. */
  tokens_cache_write_today: number;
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

/** `before_cache_expiry`: after 50 minutes idle, while the cache is warm. `on_return`: when the user next sends, before that request. `never`: off. */
export type CompactIdleMode = "before_cache_expiry" | "on_return" | "never";

/** Whether the Mac may idle-sleep. `while_working`: awake while a worker or the lead runs, plus 2 minutes. */
export type KeepAwakeMode = "off" | "while_working" | "always";

export interface Settings {
  /** What the user wants to be called. The lead's prompt uses it. Absent = not set. */
  user_name?: string;
  pushback: Pushback;
  agent_provider: string;
  /** The lead's model id within `agent_provider`. Absent = the provider's default. */
  agent_model?: string;
  worker_provider: WorkerProvider;
  auto_rebase: boolean;
  max_workers: number;
  /** Lets the lead merge PRs itself. Off by default: a merge to main may deploy. */
  lead_can_merge?: boolean;
  /** Keep the Mac from idle-sleeping. Absent = `while_working`. */
  keep_awake?: KeepAwakeMode;
  /** Keep awake on battery too. Absent = false: on battery the assertion is dropped. */
  keep_awake_on_battery?: boolean;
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
  /** User turns kept verbatim, at most. Absent = 4. */
  compact_keep_turns?: number;
  /** Token budget of the verbatim tail (2,000 to 200,000). Absent = 12,000. */
  compact_keep_tokens?: number;
  /** `provider/model` that writes summaries. Absent = the lead's own model. */
  compact_model?: string;
  /** Workers keep `docs/decisions.md` in their PRs. Absent = off. */
  decisions_export?: boolean;
  /** Idle compaction runs only when the context is above this many tokens. Absent = 60,000. */
  compact_idle_min_tokens?: number;
  /** When idle compaction runs. Absent = `before_cache_expiry`. */
  compact_idle_mode?: CompactIdleMode;
  /** `provider/model` the lead uses at a usage limit until it resets, instead of waiting. Absent = wait. */
  lead_fallback_model?: string;
  /** Config folder per worker CLI: `CLAUDE_CONFIG_DIR` for Claude Code, `CODEX_HOME` for Codex. Absent = the CLI's own. */
  worker_homes?: Partial<Record<WorkerProvider, string>>;
  /** Reasoning effort per worker CLI. Absent = the CLI's default. */
  worker_efforts?: Partial<Record<WorkerProvider, string>>;
  /** Runtime for Claude Code workers: `sdk` (default) or `print` (`claude -p`, the fallback). */
  claude_runtime?: "sdk" | "print";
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
 * A provider the lead can run on, with its models. Oasis's own loop takes API keys only, so its providers are `api`;
 * a vendor CLI (`runtime: "vendor"`) is `subscription`. `ready` is true when a key is stored on the Mac (a vendor: signed in).
 */
export interface LeadCatalogProvider {
  id: string;
  name: string;
  billing: Billing;
  ready: boolean;
  models: LeadCatalogModel[];
  /**
   * `vendor`: a worker CLI runs the lead on its own sign-in (`id` is the CLI's provider id, model `default` is the
   * CLI's own default, `ready` = installed and signed in). Absent: Oasis's own loop over pi-ai.
   */
  runtime?: "vendor";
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
  /** The signed-in account's email, as the CLI reports it (`claude auth status`, the Codex id token). Absent when unknown. */
  email?: string;
  /** The config folder this CLI runs with, from `worker_homes` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). Absent = the CLI's default. */
  config_dir?: string;
  /** What to do on the Mac when it is missing or signed out. */
  hint?: string;
  /** Models the CLI can run on, from the CLI itself where it can list them. "Default" (no flag) is always the app's own first option. */
  models?: WorkerModel[];
  /** The model the CLI uses when given no flag, when it says so. */
  current_model?: string;
  checked_at: string;
}

/**
 * What Oasis can do with one worker CLI (daemon/workers.md, "Capabilities"). The app shows a worker control only
 * when its flag is true, and never decides by provider name.
 */
export interface WorkerCapabilities {
  /** A stopped run continues the same vendor session with a new message (notes, answers, limit resets). */
  resume: boolean;
  /** Runs inside a sandbox that limits writes to the worktree. */
  sandbox: boolean;
  /** Oasis can set a reasoning effort for the run. */
  reasoning_effort: boolean;
  /** Oasis can pick the model (`worker_models`, `task.retry` `model`). */
  model_choice: boolean;
  /** Oasis passes the context limit setting to the CLI. */
  context_limit: boolean;
  /** Runs with its own config folder (`worker_homes`): another signed-in account. */
  config_dir: boolean;
  /** The vendor asks before a risky command and Oasis answers in its protocol (`task.approve`, `task.deny`). False: blocked commands come back as `approval_needed`. */
  approvals: boolean;
  /** A running worker takes a message mid-turn (`task.steer`). */
  steer: boolean;
  /** The current turn can be ended without closing the vendor session (`task.interrupt`). */
  interrupt: boolean;
  /** MCP servers can be handed to a session. */
  mcp: boolean;
  /** The runtime that drives this CLI on this Mac: `sdk`, `print`, `app-server`, `exec` or `acp`. */
  runtime: string;
}

/** What one worker run changed. `from` is the previous checkpoint's commit, or the merge base for the first run. */
export interface RunDiff {
  task: number;
  run: number;
  ref: string;
  commit: string;
  from: string;
  files: FileChange[];
}

/** A dev tool on this Mac, read from the tool itself (daemon/src/daemon/toolStatus.ts). */
export interface ToolStatus {
  name: "git" | "gh" | "xcodebuild" | "tailscale";
  installed: boolean;
  /** "2.47.1", or Xcode's "16.2". Absent when not installed. */
  version?: string;
  /** xcodebuild only: how many simulators `xcrun simctl list devices available` shows. */
  simulators?: number;
  checked_at: string;
}

/** One readiness check for a Mac that runs 24/7 (daemon/src/daemon/readiness.ts). Never carries a secret. */
export interface ReadinessCheck {
  /** `sleep`, `autorestart`, `tailscale`, `keychain`, `autostart`. */
  id: string;
  title: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  /** A command or step that fixes it. Absent when `ok`. */
  hint?: string;
}

/** Whether the daemon holds its keep-awake assertion (`caffeinate -i`), and why. */
export interface KeepAwakeState {
  held: boolean;
  /** Short reason: "Always on", "Working", "Idle", "Off", "On battery"… */
  reason: string;
  on_battery: boolean;
}

/** The last 7 days, counted from the session log. */
export interface WeekStats {
  /** Start of the window (ISO time). */
  since: string;
  /** PRs merged from the app, the terminal or the lead. */
  prs_merged: number;
  /** Tasks whose worker wrote to its log. */
  tasks_run: number;
  /** Active worker time: the gaps between a task's log lines, gaps over 10 minutes (waiting on you) left out. */
  worker_seconds: number;
  /** Tasks whose first check ran in the window, and how many of those passed. */
  checks_total: number;
  checks_first_try: number;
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
  /** Reply to `task.run_diff`, id `<task>:<run>`: the run's checkpoint against the one before (or the branch base). */
  run_diff: RunDiff;
  /** The lead's provider and model choices, id `global`. Sent again when a key or a CLI's sign-in changes. */
  lead_catalog: { providers: LeadCatalogProvider[] };
  /** One worker CLI's status, id = its provider. */
  worker_cli: WorkerCliStatus;
  /** One dev tool's status, id = its name. */
  tool: ToolStatus;
  /** The last 7 days, id `week`. Sent again on `refresh`. */
  stats: WeekStats;
  /** Readiness checks, id `global`. Sent when a check changes and on `refresh` of `readiness`. */
  readiness: { checks: ReadinessCheck[] };
  /** Keep-awake state, id `global`. Sent when it changes. */
  keep_awake: KeepAwakeState;
  /** The GitHub user `gh` is signed in as; null when signed out. */
  github_login: string;
  /** Replies to `repo.overview` (id `<workspace>|<repo>`), `repo.prs` (id `<workspace>|<repo>|<state>|<cursor or 0>`) and `pr.view` (id `<workspace>|<repo>|<number>`). */
  repo_overview: RepoOverview;
  repo_prs: RepoPrPage;
  gh_pr: GhPrDetail;
  /** A workspace's environment, id = workspace. Names and status only, never a value. */
  env: EnvState;
  /** Replies to `fs.list` (id `<workspace>|<path>`) and `fs.read` (id `<workspace>|<path>|<offset>`). */
  fs_dir: FsDir;
  fs_file: FsChunk;
  /** Replies to `repo.graph` (id `<workspace>|<repo>|<cursor or 0>`) and `repo.commit` (id `<workspace>|<repo>|<sha>`). */
  repo_graph: RepoGraphPage;
  repo_commit: RepoCommitDetail;
}

// ---- Files and commit graph (reads) ----

export interface FsEntry {
  name: string;
  kind: "dir" | "file" | "link";
  /** Bytes; files only. */
  size?: number;
  modified: string;
  /** Git state in its repo: `modified`, `added`, `deleted`, `renamed`, `untracked`, `conflicted`. A folder takes the state of anything changed under it (`modified`). */
  git?: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
  /** Set on a folder that is one of the workspace's repos: the repo id. */
  repo?: string;
}

export interface FsDir {
  workspace: string;
  /** Relative to the workspace folder; "" is the folder itself. */
  path: string;
  entries: FsEntry[];
  /** The repo the folder is in, if any. */
  repo?: string;
  read_at: string;
}

export interface FsChunk {
  workspace: string;
  path: string;
  size: number;
  modified: string;
  offset: number;
  /** Base64 of up to FS_CHUNK bytes from `offset`. */
  data: string;
  /** Absent on the last chunk. */
  next_offset?: number;
}

export interface GraphCommit {
  sha: string;
  parents: string[];
  subject: string;
  author: string;
  date: string;
  /** Branch and tag names pointing here: `HEAD -> main`, `origin/main`, `tag: v1`, as `git log --decorate` prints them. */
  refs: string[];
}

export interface RepoGraphPage {
  workspace: string;
  repo: string;
  /** Every local and remote branch, newest first in topological order. */
  commits: GraphCommit[];
  /** The checked-out branch; absent when detached. */
  head?: string;
  next_cursor?: string;
  read_at: string;
}

export interface RepoCommitDetail {
  workspace: string;
  repo: string;
  sha: string;
  parents: string[];
  author: string;
  email: string;
  date: string;
  /** The full message. */
  message: string;
  refs: string[];
  /** Files changed against the first parent, with diff lines (capped like `pr.diff`). */
  files: FileChange[];
}

export type EnvVarStatus = "set" | "missing" | "default";

export interface EnvVarState {
  name: string;
  kind: "secret" | "config";
  purpose: string;
  /** The repo whose manifest declares it (the first, when several do). */
  repo: string;
  required: boolean;
  tier: "test" | "dev" | "production";
  status: EnvVarStatus;
  set_at?: string;
}

export interface EnvProfileState {
  repo: string;
  name: string;
  /** The command text, shown before approval. */
  run: string;
  needs: string[];
  service: boolean;
  /** Hash of the command text; `env.approve` sends it back. */
  hash: string;
  approved: boolean;
  last?: { ok: boolean; at: string };
}

export interface EnvSetupState {
  repo: string;
  commands: string[];
  hash: string;
  approved: boolean;
}

export interface EnvState {
  vars: EnvVarState[];
  profiles: EnvProfileState[];
  setup: EnvSetupState[];
  /** Manifest problems per repo, for the portal. */
  problems?: { repo: string; message: string }[];
}

export type EntityName = keyof EntityMap;

export const ENTITY_NAMES = [
  "workspace", "task", "pr", "plan", "plan_limit", "setting", "pr_diff", "transcript", "evidence", "run_diff", "lead_catalog", "worker_cli", "tool", "stats", "readiness", "keep_awake", "github_login", "repo_overview", "repo_prs", "gh_pr", "env", "fs_dir", "fs_file", "repo_graph", "repo_commit",
] as const satisfies readonly EntityName[];
