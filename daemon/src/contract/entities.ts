// State entities carried by `snapshot` and `state` frames (docs/protocol.md).

import type { KeepAwakeMode, MergeMethod, WorkerProvider } from "./common.ts";
import type { UnpushedWork } from "../github/git.ts";
import type {
  BlobChunk, InboxSearch, InboxSession, InboxThreadView, InboxThreadsPage, Message, Preapproved, Thread, WorkspaceAgents,
} from "./inbox.ts";

/** The owner's Tailscale identity. */
export interface TailnetOwner {
  login: string;
  name: string;
  avatar_url?: string;
}

/** One node of the owner's tailnet, as the Settings tab lists it. */
export interface TailnetDevice {
  /** The node's StableID, else its DNS name. */
  id: string;
  name: string;
  os: string;
  online: boolean;
  /** ISO time the node was last seen, when Tailscale reports one. */
  last_seen?: string;
  /** This Mac. */
  self: boolean;
  /** Runs Oasis: this Mac or a peer that answers on the daemon port. */
  oasis: boolean;
  /** A signed-in client on this daemon comes from this node now. */
  connected: boolean;
}

/** A paired device. Token hashes never leave the daemon. */
export interface PairedDevice {
  device: string;
  created_at: string;
}

export interface Machine {
  id: string;
  name: string;
  /** Tailscale MagicDNS name (short host or full DNS). */
  host?: string;
  /** Hardware model, e.g. "Mac mini". */
  model?: string;
  version: string;
  /** When this daemon started (ISO time), for uptime display. */
  started_at?: string;
  /** The tailnet domain, such as `tail1234.ts.net`, when Tailscale is running on this Mac. */
  tailnet?: string;
  /** Active parent directory where managed workspaces live, e.g. `/Users/hiten/Workspaces`. */
  workspace_root?: string;
}

export interface Repo {
  /** "owner/name" (or "local/<dir>" when no origin remote exists). */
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
  archived: boolean;
  /** True when Oasis created the folder (clone or new repo): only then may delete remove it. */
  managed?: boolean;
  /** Which agents may be tagged in this workspace's inbox. Missing = enabled when the CLI is installed. */
  agents?: WorkspaceAgents;
  /** Missing = both true. */
  preapproved?: Preapproved;
}

export interface FileChange {
  path: string;
  added: number;
  removed: number;
  diff?: string[];
}

// ---- Repos tab: GitHub as the app sees it ----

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
}

export interface RepoStatus {
  branch: string;
  upstream?: string;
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
  ahead: number;
  behind: number;
  presence: "both" | "local" | "remote";
  is_default: boolean;
  current: boolean;
  pr?: number;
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
  github: boolean;
  github_error?: string;
  url?: string;
  status: RepoStatus;
  prs: GhPrRow[];
  counts?: { open: number; merged: number; closed: number };
  branches: RepoBranch[];
  commits: RepoCommit[];
  commits_from: string;
  default_behind: number;
  read_at: string;
}

export interface RepoPrPage {
  workspace: string;
  repo: string;
  state: "open" | "merged" | "closed";
  prs: GhPrRow[];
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

/** One `gh` account on github.com. `active` is the one `gh` uses now. */
export interface GithubAccount {
  login: string;
  active: boolean;
}

/** One repository returned by `github.repos` (owned, collaborator, or org member; public or private). */
export interface GithubRepo {
  id: string;
  name: string;
  owner: string;
  private: boolean;
  description?: string;
  default_branch: string;
  updated_at: string;
  role: "owner" | "collaborator" | "org";
}

export interface GithubReposPage {
  repos: GithubRepo[];
  read_at: string;
}

export interface PlanLimitWindow {
  window: string;
  used: number;
  resets_at: string;
}

export interface PlanLimit {
  provider: WorkerProvider;
  group?: string;
  plan?: string;
  account?: string;
  windows: PlanLimitWindow[];
  read_at: string;
}

export interface Settings {
  user_name?: string;
  keep_awake?: KeepAwakeMode;
  /** When a `timed` keep-awake ends. */
  keep_awake_until?: string;
  keep_awake_on_battery?: boolean;
  merge_method?: MergeMethod;
  delete_branch?: boolean;
  worker_homes?: Partial<Record<WorkerProvider, string>>;
}

export interface WorkerModel {
  id: string;
  name: string;
}

/** The vendor's desktop app on the Mac, read from its Info.plist. */
export interface DesktopAppInfo {
  name: string;
  version?: string;
}

export interface WorkerCliStatus {
  provider: WorkerProvider;
  /** The CLI runs (on PATH, or the one bundled in the desktop app). */
  installed: boolean;
  version?: string;
  signed_in: boolean;
  account?: string;
  plan?: string;
  email?: string;
  hint?: string;
  models?: WorkerModel[];
  current_model?: string;
  config_dir?: string;
  /** Set when the vendor's desktop app is installed, whether or not the CLI is. */
  app?: DesktopAppInfo;
  checked_at: string;
}

export interface ToolStatus {
  name: "git" | "gh" | "xcodebuild" | "tailscale";
  installed: boolean;
  version?: string;
  simulators?: number;
  checked_at: string;
}

export interface ReadinessCheck {
  id: string;
  title: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  hint?: string;
}

export interface KeepAwakeState {
  held: boolean;
  reason: string;
  on_battery: boolean;
  /** When a timed hold ends. */
  until?: string;
}

export interface BatteryStatus {
  percent: number;
  charging: boolean;
  charged: boolean;
  /** To empty on battery, to full while charging. */
  minutes_left?: number;
}

export interface MachineStatus {
  power_source: "ac" | "battery" | "unknown";
  /** Missing on a Mac without a battery. */
  battery?: BatteryStatus;
  /** One-minute load average. */
  cpu_load: number;
  cpu_count: number;
  memory_total: number;
  memory_free_percent?: number;
  disk_total?: number;
  disk_free?: number;
  uptime_s: number;
  read_at: string;
}

// ---- Files, host browsing, inspect, and commit graph (reads) ----

export interface FsEntry {
  name: string;
  kind: "dir" | "file" | "link";
  size?: number;
  modified: string;
  git?: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
  repo?: string;
}

export interface FsDir {
  workspace: string;
  path: string;
  entries: FsEntry[];
  repo?: string;
  read_at: string;
}

export interface FsChunk {
  workspace: string;
  path: string;
  size: number;
  modified: string;
  offset: number;
  data: string;
  next_offset?: number;
}

export interface HostFsEntry {
  name: string;
  path: string;
  is_repo: boolean;
  repo_slug?: string;
  has_remote?: boolean;
}

export interface HostDir {
  path: string;
  parent?: string;
  entries: HostFsEntry[];
  read_at: string;
}

export interface WorkspaceInspect {
  workspace: string;
  folder: string;
  managed: boolean;
  unpushed: UnpushedWork[];
  read_at: string;
}

export interface GraphCommit {
  sha: string;
  parents: string[];
  subject: string;
  author: string;
  date: string;
  refs: string[];
}

export interface RepoGraphPage {
  workspace: string;
  repo: string;
  commits: GraphCommit[];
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
  message: string;
  refs: string[];
  files: FileChange[];
}

export interface RepoCheckResult {
  workspace: string;
  repo: string;
  command: string;
  ok: boolean;
  exit_code: number;
  duration_ms: number;
  output: string;
  ran_at: string;
}

/** One live terminal of the node that asks. Never listed to another node. */
export interface TerminalSession {
  terminal: string;
  workspace: string;
  started_at: string;
}

/** Phone terminal access as one connection sees it. Read only on the socket: only the Mac changes it. */
export interface TerminalStatus {
  enabled: boolean;
  /** `unavailable`: not a Tailscale connection, so it can never open a terminal. */
  access: "unavailable" | "none" | "pending" | "approved" | "revoked";
  sessions: TerminalSession[];
}

/** One repo's local git state. No fetch, no `gh`. */
export interface RepoLocalStatus {
  repo: string;
  /** Absent when `detached`. */
  branch?: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  /** Staged, unstaged and conflicted paths. */
  changed: number;
  /** Untracked paths that are not ignored. */
  untracked: number;
  /** Absent on an unborn branch. */
  head?: string;
}

export interface WorkspaceStatus {
  workspace: string;
  repos: RepoLocalStatus[];
  read_at: string;
}

/** What `handoff.save` pushed for one repo, and what `handoff.receive` is given back. */
export interface HandoffRepo {
  repo: string;
  /** The commit on the carrier branch. */
  commit: string;
  /** The source's HEAD when saved. Absent on an unborn source. */
  base?: string;
  /** Absent when the source HEAD was detached. */
  source_branch?: string;
  /** `head`: the tree had no changes, the current commit was pushed as it is. */
  kind: "snapshot" | "head";
}

export interface HandoffSaved {
  workspace: string;
  /** The carrier branch on origin: `oasis/handoff/<workspace>-<YYYYMMDD>-<HHMMSS>Z`. */
  branch: string;
  created_at: string;
  repos: HandoffRepo[];
  skipped: { repo: string; reason: "clean" | "not_github" }[];
}

export interface HandoffDirtyRepo {
  repo: string;
  branch?: string;
  changed: number;
  untracked: number;
}

export interface HandoffReceivedRepo {
  repo: string;
  /** The branch now checked out. */
  branch: string;
  /** HEAD of that branch after the receive. */
  commit: string;
  /** With `save_local`: the local branch that holds the target's old work. */
  saved_branch?: string;
  /** With `save_local`: the stash commit that holds it too. */
  stash?: string;
}

export type HandoffReceiveResult =
  | { received: true; carrier_deleted: boolean; repos: HandoffReceivedRepo[] }
  | { received: false; dirty: HandoffDirtyRepo[] };

/** Entities a `state` frame can upsert. */
export interface EntityMap {
  workspace: Workspace;
  plan_limit: PlanLimit;
  setting: unknown;
  worker_cli: WorkerCliStatus;
  tool: ToolStatus;
  readiness: { checks: ReadinessCheck[] };
  keep_awake: KeepAwakeState;
  machine_status: MachineStatus;
  github_login: string;
  github_accounts: GithubAccount[];
  github_repos: GithubReposPage;
  repo_overview: RepoOverview;
  repo_prs: RepoPrPage;
  gh_pr: GhPrDetail;
  repo_check: RepoCheckResult;
  fs_dir: FsDir;
  fs_file: FsChunk;
  host_dir: HostDir;
  workspace_inspect: WorkspaceInspect;
  workspace_status: WorkspaceStatus;
  repo_graph: RepoGraphPage;
  repo_commit: RepoCommitDetail;
  terminal: TerminalStatus;
  thread: Thread;
  message: Message;
  inbox_threads: InboxThreadsPage;
  inbox_thread: InboxThreadView;
  inbox_session: InboxSession;
  inbox_search: InboxSearch;
  blob: BlobChunk;
}

export type EntityName = keyof EntityMap;

export const ENTITY_NAMES = [
  "workspace", "plan_limit", "setting",
  "worker_cli", "tool", "readiness", "keep_awake", "machine_status", "github_login", "github_accounts", "github_repos",
  "repo_overview", "repo_prs", "gh_pr", "repo_check", "fs_dir", "fs_file", "host_dir", "workspace_inspect", "workspace_status",
  "repo_graph", "repo_commit", "terminal",
  "thread", "message", "inbox_threads", "inbox_thread", "inbox_session", "inbox_search", "blob",
] as const satisfies readonly EntityName[];
