// WebSocket frames. Source: docs/protocol.md. JSON text frames; dictation audio is binary.

import type { LogEvent } from "./events.ts";
import type { Command } from "./commands.ts";
import type { WorkerProvider } from "./common.ts";
import type {
  EntityName, EnvState, LeadCatalogProvider, Machine, KeepAwakeState, ReadinessCheck, ToolStatus, WeekStats, WorkerCapabilities, WorkerCliStatus, Plan, PlanLimit, PullRequest, Settings, Task, UsageSummary, Workspace,
} from "./entities.ts";

// ---- From the app ----

export interface HelloFrame {
  type: "hello";
  /** Left out on a tailnet connection: the tailnet is the login (docs/protocol.md). */
  token?: string;
  app_version: string;
  /** Last `seq` the app holds, per session. */
  cursors: Record<string, number>;
}

export interface PairFrame {
  type: "pair";
  code: string;
  device: string;
}

/** Typed command frame: `cmd` and `args` stay paired. */
export type TypedCommandFrame = { type: "command"; id: string } & {
  [C in Command as C["cmd"]]: { cmd: C["cmd"]; args: C["args"] };
}[Command["cmd"]];

export type ClientFrame = HelloFrame | TypedCommandFrame | PairFrame;

// ---- From the daemon ----

export interface SnapshotFrame {
  type: "snapshot";
  machine: Machine;
  workspaces: Workspace[];
  tasks: Task[];
  /** Files and state; diffs only on request. */
  prs: PullRequest[];
  /** Every version. */
  plans: Plan[];
  plan_limits: PlanLimit[];
  usage: UsageSummary;
  settings: Settings;
  /** The lead's provider and model choices with real context windows. */
  lead_catalog?: LeadCatalogProvider[];
  /** Each worker CLI: installed, version, sign-in and plan, as the CLI reports them. */
  worker_clis?: WorkerCliStatus[];
  /** What Oasis can do with each worker CLI. Fixed per daemon version. */
  worker_capabilities: Record<WorkerProvider, WorkerCapabilities>;
  /** git, gh, xcodebuild and Tailscale on this Mac, as the tools report them. */
  tools?: ToolStatus[];
  /** The last 7 days from the session log, for Profile. */
  stats?: WeekStats;
  /** Readiness checks for a Mac that runs 24/7 (sleep, autorestart, Tailscale, Keychain, autostart). */
  readiness?: ReadinessCheck[];
  /** Whether the daemon holds its keep-awake assertion, and why. */
  keep_awake?: KeepAwakeState;
  /** The GitHub user `gh` is signed in as on this Mac. Absent when gh is missing or signed out. */
  github_login?: string;
  /** Other online Macs on the same tailnet that run Oasis. Empty when Tailscale is off. */
  peers: TailnetPeerInfo[];
  /** Environment state by workspace id. */
  env?: Record<string, EnvState>;
}

export interface TailnetPeerInfo {
  name: string;
  /** Short MagicDNS name. */
  host: string;
  /** Full MagicDNS name. */
  dns: string;
}

export interface EventFrame {
  type: "event";
  /** A log line exactly as stored. */
  event: LogEvent;
}

export interface StateFrame {
  type: "state";
  entity: EntityName;
  id: string;
  /** null removes the entity. */
  value: unknown;
}

export interface AckFrame {
  type: "ack";
  id: string;
  ok: boolean;
  error?: string;
  /** Command-specific reply, e.g. `{workspace: "<id>"}` for workspace.create. */
  result?: Record<string, unknown>;
}

export type DictationFrame =
  | { type: "dictation"; id: string; draft: string }
  | { type: "dictation"; id: string; final: string }
  | { type: "dictation"; id: string; error: string };

/** Streamed text of the lead's reply. Not stored, not replayed (docs/protocol.md). */
export interface DeltaFrame {
  type: "delta";
  session: string;
  turn: number;
  text: string;
}

export interface PairedFrame {
  type: "paired";
  token: string;
  machine: { id: string; model: string; version: string };
}

export type ErrorCode = "unpaired" | "bad_code" | (string & {});

export interface ErrorFrame {
  type: "error";
  code: ErrorCode;
  message?: string;
}

/** Output of `env.run`, streamed before the ack. Values are already redacted to `[NAME]`. */
export interface RunFrame {
  type: "run";
  id: string;
  chunk: string;
}

export type ServerFrame = RunFrame | SnapshotFrame | EventFrame | StateFrame | AckFrame | DictationFrame | DeltaFrame | PairedFrame | ErrorFrame;

export type Frame = ClientFrame | ServerFrame;
