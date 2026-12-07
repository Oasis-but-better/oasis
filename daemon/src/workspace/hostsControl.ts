// What the workspace handlers need from the agents' remote-control hosts. The CLI implements it (`cli/hosts.ts`);
// the CLI and the daemon share that one implementation.

import type { Workspace, WorkspaceHosts, WorkspaceHostStatus } from "../contract/index.ts";

export interface HostsControl {
  /**
   * Apply the keys of `change` to `ws` (its `hosts` already merged). `others` are the other workspaces.
   * claude on: trust the folder, install its LaunchAgent. off: remove it.
   * agy on: trust the folder, make sure the agy daemon runs. off: stop it when no other workspace wants it.
   * Throws when a host cannot be set up; the steps already done are undone first, back to `prev` (default: all off).
   */
  apply(ws: Workspace, change: WorkspaceHosts, others: Workspace[], prev?: WorkspaceHosts): Promise<void>;
  /** Delete or archive: remove the Claude host, stop agy when nothing wants it. Best effort, never throws. */
  remove(ws: Workspace, others: Workspace[]): Promise<void>;
  /** Live status per workspace id: one `launchctl list`, one `agy remote-control status`, log tails. */
  status(workspaces: Workspace[]): Promise<Record<string, WorkspaceHostStatus>>;
}
