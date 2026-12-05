// Commands from the app. Source: docs/protocol.md.

import type { KeepAwakeMode, MergeMethod, WorkerProvider } from "./common.ts";
import type { HandoffRepo } from "./entities.ts";
import type { AttachmentRef, HandoffRef, InboxAgent, InboxFilter, Preapproved, WorkspaceAgents } from "./inbox.ts";

export type WorkspaceSource =
  | { kind: "github"; repos: string[] }
  | { kind: "new"; repo: string; private?: boolean }
  | { kind: "folder"; path: string };

export interface WorkspaceUpdate {
  name?: string;
  /** Check command per repo id; null clears it. */
  checks?: Record<string, string | null>;
  agents?: WorkspaceAgents;
  preapproved?: Preapproved;
}

/** Providers whose desktop app Oasis can open on the Mac (Kimi has none). */
export const DESKTOP_APP_PROVIDERS = ["claude-code", "codex", "antigravity"] as const satisfies readonly WorkerProvider[];
export type DesktopAppProvider = (typeof DESKTOP_APP_PROVIDERS)[number];

export const REFRESH_KINDS = ["limits", "worker_clis", "tools", "repos", "readiness", "machine"] as const;
export type RefreshKind = (typeof REFRESH_KINDS)[number];

export type Command =
  | { cmd: "workspace.create"; args: { name: string; source: WorkspaceSource } }
  | { cmd: "workspace.update"; args: { workspace: string } & WorkspaceUpdate }
  | { cmd: "workspace.archive"; args: { workspace: string } }
  | { cmd: "workspace.restore"; args: { workspace: string } }
  | { cmd: "workspace.delete"; args: { workspace: string; force?: boolean } }
  | { cmd: "workspace.inspect"; args: { workspace: string } }
  | { cmd: "workspace.open_app"; args: { workspace: string; provider: DesktopAppProvider } }
  | { cmd: "repo.add"; args: { workspace: string; repo: string; create?: boolean; private?: boolean } }
  | { cmd: "repo.attach_github"; args: { workspace: string; path?: string; repo: string; private?: boolean; create?: boolean } }
  | { cmd: "repo.remove"; args: { workspace: string; repo: string } }
  | { cmd: "repo.fetch"; args: { workspace: string; repo: string } }
  | { cmd: "repo.pull"; args: { workspace: string; repo: string } }
  | { cmd: "repo.checkout"; args: { workspace: string; repo: string; branch: string } }
  | { cmd: "repo.run_check"; args: { workspace: string; repo: string } }
  | {
      cmd: "settings.update";
      args: {
        user_name?: string;
        merge_method?: MergeMethod;
        keep_awake?: KeepAwakeMode;
        /** With `keep_awake: "timed"`: how long, from when the Mac applies it (1 to 1440). */
        keep_awake_minutes?: number;
        keep_awake_on_battery?: boolean;
        delete_branch?: boolean;
        worker_homes?: Partial<Record<WorkerProvider, string | null>>;
      };
    }
  | { cmd: "pr.merge"; args: { workspace: string; repo: string; number: number; method?: MergeMethod; delete_branch?: boolean } }
  | { cmd: "pr.close"; args: { workspace: string; repo: string; number: number; delete_branch?: boolean } }
  | { cmd: "repo.overview"; args: { workspace: string; repo: string; fresh?: boolean } }
  | { cmd: "repo.prs"; args: { workspace: string; repo: string; state: "open" | "merged" | "closed"; cursor?: string; fresh?: boolean } }
  | { cmd: "pr.view"; args: { workspace: string; repo: string; number: number; fresh?: boolean } }
  | { cmd: "github.repos"; args: { fresh?: boolean } }
  | { cmd: "fs.browse"; args: { path?: string } }
  | { cmd: "fs.list"; args: { workspace: string; path: string; hidden?: boolean } }
  | { cmd: "fs.read"; args: { workspace: string; path: string; offset?: number } }
  | { cmd: "repo.graph"; args: { workspace: string; repo: string; cursor?: string; fresh?: boolean } }
  | { cmd: "repo.commit"; args: { workspace: string; repo: string; sha: string } }
  | { cmd: "workspace.status"; args: { workspace: string } }
  | { cmd: "handoff.save"; args: { workspace: string; repos?: string[] } }
  | { cmd: "handoff.receive"; args: { workspace: string; branch: string; repos: HandoffRepo[]; save_local?: boolean } }
  | { cmd: "inbox.send"; args: { workspace: string; agent: InboxAgent; text: string; handoff_from?: HandoffRef; attachments?: AttachmentRef[] } }
  | { cmd: "inbox.handoff_note"; args: { thread: string; to: string } }
  | { cmd: "inbox.handed_over"; args: { thread: string; to: HandoffRef } }
  | { cmd: "inbox.reply"; args: { thread: string; text: string; fresh?: boolean; agent?: InboxAgent; attachments?: AttachmentRef[] } }
  | { cmd: "inbox.done"; args: { thread: string } }
  | { cmd: "inbox.reopen"; args: { thread: string } }
  | { cmd: "inbox.forward"; args: { thread: string; agent: InboxAgent; note?: string } }
  | { cmd: "inbox.read"; args: { thread: string } }
  | { cmd: "inbox.threads"; args: { workspace?: string; filter: InboxFilter; cursor?: string } }
  | { cmd: "inbox.thread"; args: { thread: string } }
  | { cmd: "inbox.session"; args: { thread: string } }
  | { cmd: "inbox.search"; args: { workspace?: string; query: string; limit?: number } }
  | { cmd: "blob.read"; args: { sha256: string; offset?: number } }
  | { cmd: "blob.put"; args: { name: string; data: string } }
  | { cmd: "agent.reply"; args: { markdown: string; attachments?: string[]; pr_url?: string } }
  | { cmd: "agent.ask"; args: { markdown: string; attachments?: string[] } }
  | { cmd: "agent.search"; args: { query: string; limit?: number } }
  | { cmd: "machine.display_off"; args: Record<string, never> }
  | { cmd: "github.switch"; args: { login: string } }
  | { cmd: "device.revoke"; args: { device: string } }
  | { cmd: "refresh"; args: { what?: RefreshKind[] } };

export type CommandName = Command["cmd"];

export type CommandArgs<C extends CommandName> = Extract<Command, { cmd: C }>["args"];

export const COMMAND_NAMES = [
  "workspace.create", "workspace.update", "workspace.archive", "workspace.restore", "workspace.delete", "workspace.inspect", "workspace.open_app",
  "repo.add", "repo.attach_github", "repo.remove",
  "repo.fetch", "repo.pull", "repo.checkout", "repo.run_check",
  "settings.update",
  "pr.merge", "pr.close",
  "repo.overview", "repo.prs", "pr.view", "github.repos",
  "fs.browse", "fs.list", "fs.read",
  "repo.graph", "repo.commit",
  "workspace.status", "handoff.save", "handoff.receive",
  "inbox.send", "inbox.handoff_note", "inbox.handed_over", "inbox.reply", "inbox.done", "inbox.reopen", "inbox.forward", "inbox.read", "inbox.threads", "inbox.thread", "inbox.session", "inbox.search", "blob.read", "blob.put",
  "agent.reply", "agent.ask", "agent.search",
  "machine.display_off", "github.switch", "device.revoke", "refresh",
] as const satisfies readonly CommandName[];
