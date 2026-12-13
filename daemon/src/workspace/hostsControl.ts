// What the workspace and settings handlers need from the agents' remote-control hosts.
// The CLI implements it (`cli/hosts.ts`); the CLI and the daemon share that one implementation.

import type { MachineHostStatus, Workspace, WorkspaceHostStatus } from "../contract/index.ts";

export interface HostServing {
  claude: boolean;
  agy: boolean;
}

export interface HostsStatusResult {
  workspaces: Record<string, WorkspaceHostStatus>;
  machine: MachineHostStatus;
}

export interface OpenSessionResult {
  url: string;
  harness: "claude" | "agy";
  instance?: string;
  folder: string;
  note?: string;
}

export interface HostsControl {
  /** Machine-level switch: ON provisions/starts for all active workspaces; OFF removes/stops. */
  setServing(which: "claude" | "agy", on: boolean, workspaces: Workspace[]): Promise<void>;
  /** Ensure/re-place hosts for one active workspace according to current machine serving flags. */
  syncWorkspace(ws: Workspace, serving: HostServing): Promise<void>;
  /** Archive or delete: remove this workspace's Claude host. Best effort, never throws. */
  removeWorkspace(ws: Workspace): Promise<void>;
  /** Open a fresh remote-control session for a workspace. */
  openSession(ws: Workspace, harness: "claude" | "agy", serving: HostServing, opts?: { timeoutMs?: number; pollMs?: number }): Promise<OpenSessionResult>;
  /** Live status per workspace and machine-wide. */
  status(workspaces: Workspace[], serving: HostServing): Promise<HostsStatusResult>;
}
