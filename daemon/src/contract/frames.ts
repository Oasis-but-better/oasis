// WebSocket frames. Source: docs/protocol.md. JSON text frames.

import type { Command } from "./commands.ts";
import type {
  EntityName, FactoryLoopState, FactoryRun, GithubAccount, KeepAwakeState, Machine, MachineHostStatus, MachineStatus, PairedDevice, PostMergeReport, PrReviewSignal, ReadinessCheck, Settings, TailnetDevice, TailnetOwner, ToolStatus, WorkerCliStatus, Workspace,
} from "./entities.ts";

// ---- From the app ----

export interface HelloFrame {
  type: "hello";
  /** Left out on a tailnet connection: the tailnet is the login (docs/protocol.md). */
  token?: string;
  app_version: string;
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
  settings: Settings;
  worker_clis?: WorkerCliStatus[];
  tools?: ToolStatus[];
  readiness?: ReadinessCheck[];
  keep_awake?: KeepAwakeState;
  machine_status?: MachineStatus;
  host_status?: MachineHostStatus;
  github_login?: string;
  /** The Mac's `gh` accounts on github.com. Left out when gh is missing. */
  github_accounts?: GithubAccount[];
  peers: TailnetPeerInfo[];
  /** The owner's Tailscale identity. Left out when Tailscale is missing or not running. */
  owner?: TailnetOwner;
  /** The owner's tailnet nodes. Left out with `owner`. */
  devices?: TailnetDevice[];
  /** Paired devices that are not revoked, agent run tokens excluded. */
  paired?: PairedDevice[];
  /** Pending human PR review/comment signals. */
  pr_reviews?: PrReviewSignal[];
  /** Latest post-merge cleanup reports per repo. */
  post_merges?: PostMergeReport[];
  /** AFK Sandcastle factory runs. */
  factory_runs?: FactoryRun[];
  /** Active AFK factory loop states per repo. */
  factory_states?: FactoryLoopState[];
}

export interface TailnetPeerInfo {
  name: string;
  host: string;
  dns: string;
}

export interface StateFrame {
  type: "state";
  entity: EntityName;
  id: string;
  value: unknown;
}

export interface AckFrame {
  type: "ack";
  id: string;
  ok: boolean;
  error?: string;
  result?: Record<string, unknown>;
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

export type ServerFrame = SnapshotFrame | StateFrame | AckFrame | PairedFrame | ErrorFrame;

export type Frame = ClientFrame | ServerFrame;
