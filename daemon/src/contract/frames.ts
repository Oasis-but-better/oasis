// WebSocket frames. Source: docs/protocol.md. JSON text frames.

import type { Command } from "./commands.ts";
import type { Thread } from "./inbox.ts";
import type {
  EntityName, GithubAccount, KeepAwakeState, Machine, MachineStatus, PairedDevice, PlanLimit, ReadinessCheck, Settings, TailnetDevice, TailnetOwner, TerminalStatus, ToolStatus, WorkerCliStatus, Workspace,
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

/** Opens a login shell in the workspace's stored folder. `id` ties the reply to the request. */
export interface TerminalOpenFrame {
  type: "terminal.open";
  id: string;
  workspace: string;
  cols: number;
  rows: number;
}

/** Takes over a session this node opened before. The reply carries the recent output. */
export interface TerminalAttachFrame {
  type: "terminal.attach";
  id: string;
  terminal: string;
  cols: number;
  rows: number;
}

export interface TerminalInputFrame {
  type: "terminal.input";
  terminal: string;
  /** Base64, at most `TERMINAL_LIMITS.inputBytes` decoded. */
  data: string;
}

export interface TerminalResizeFrame {
  type: "terminal.resize";
  terminal: string;
  cols: number;
  rows: number;
}

/** Stops the output to this connection; the shell keeps running until the detach limit. */
export interface TerminalDetachFrame {
  type: "terminal.detach";
  terminal: string;
}

/** Ends the shell. */
export interface TerminalCloseFrame {
  type: "terminal.close";
  terminal: string;
}

export type TerminalClientFrame =
  | TerminalOpenFrame | TerminalAttachFrame | TerminalInputFrame | TerminalResizeFrame | TerminalDetachFrame | TerminalCloseFrame;

export type ClientFrame = HelloFrame | TypedCommandFrame | PairFrame | TerminalClientFrame;

// ---- From the daemon ----

export interface SnapshotFrame {
  type: "snapshot";
  machine: Machine;
  workspaces: Workspace[];
  plan_limits: PlanLimit[];
  settings: Settings;
  worker_clis?: WorkerCliStatus[];
  tools?: ToolStatus[];
  readiness?: ReadinessCheck[];
  keep_awake?: KeepAwakeState;
  machine_status?: MachineStatus;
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
  /** Threads that are not done, plus done ones updated in the last 7 days, at most 1000. */
  threads?: Thread[];
  /** As this connection sees it. */
  terminal?: TerminalStatus;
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

/** Reply to `terminal.open` and `terminal.attach`. */
export interface TerminalOpenedFrame {
  type: "terminal.opened";
  id: string;
  terminal: string;
  workspace: string;
  reattached: boolean;
  /** On reattach: the recent output (base64), to draw on an empty screen. */
  replay?: string;
}

export const TERMINAL_DENY_REASONS = [
  "off", "pending", "revoked", "not_tailnet", "unknown_workspace", "limit", "not_found", "unavailable",
] as const;
export type TerminalDenyReason = (typeof TERMINAL_DENY_REASONS)[number];

/** Refusal of `terminal.open` or `terminal.attach`. */
export interface TerminalDeniedFrame {
  type: "terminal.denied";
  id: string;
  reason: TerminalDenyReason;
  message: string;
}

export interface TerminalOutputFrame {
  type: "terminal.output";
  terminal: string;
  /** Counts up by one from 1 within one attachment. */
  seq: number;
  /** Base64 of raw bytes; a multi-byte character may span two frames. */
  data: string;
}

export const TERMINAL_END_REASONS = ["exited", "closed", "revoked", "off", "detached", "shutdown"] as const;
export type TerminalEndReason = (typeof TERMINAL_END_REASONS)[number];

export interface TerminalExitFrame {
  type: "terminal.exit";
  terminal: string;
  reason: TerminalEndReason;
  code?: number;
}

export type TerminalServerFrame = TerminalOpenedFrame | TerminalDeniedFrame | TerminalOutputFrame | TerminalExitFrame;

export type ServerFrame = SnapshotFrame | StateFrame | AckFrame | PairedFrame | ErrorFrame | TerminalServerFrame;

export type Frame = ClientFrame | ServerFrame;
