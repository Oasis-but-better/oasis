// Per-task tokens for `oasis run`. One token per task (or vendor lead), scoped to one workspace and worktree,
// valid until the task ends. Held in memory: a daemon restart ends them, and a worker relaunch mints a new one.

import { randomBytes } from "node:crypto";

export interface TaskScope {
  workspace: string;
  /** The caller's worktree: the cwd of every profile it runs. */
  worktree: string;
  repo?: string;
  task?: number;
  /** `user`: the Mac owner on a device token, never revoked. */
  kind: "worker" | "lead" | "user";
}

export class TaskTokens {
  private readonly byToken = new Map<string, { key: string; scope: TaskScope }>();
  private readonly byKey = new Map<string, string>();
  private readonly listeners: ((scope: TaskScope, key: string) => void)[] = [];

  /** The token for `key`, minted on first use. The same key gets the same token until it is revoked. */
  mint(key: string, scope: TaskScope): string {
    const have = this.byKey.get(key);
    if (have) return have;
    const token = `ot_${randomBytes(24).toString("hex")}`;
    this.byToken.set(token, { key, scope });
    this.byKey.set(key, token);
    return token;
  }

  resolve(token: string): TaskScope | undefined {
    return this.byToken.get(token)?.scope;
  }

  revoke(key: string): void {
    const token = this.byKey.get(key);
    if (!token) return;
    const entry = this.byToken.get(token);
    this.byKey.delete(key);
    this.byToken.delete(token);
    if (entry) for (const fn of this.listeners) fn(entry.scope, key);
  }

  revokeAll(): void {
    for (const key of [...this.byKey.keys()]) this.revoke(key);
  }

  /** Called after a token is revoked, with its scope. The runner stops that scope's services. */
  onRevoke(fn: (scope: TaskScope, key: string) => void): void {
    this.listeners.push(fn);
  }
}

export const taskKey = (task: number): string => `task:${task}`;
export const leadKey = (workspace: string): string => `lead:${workspace}`;
