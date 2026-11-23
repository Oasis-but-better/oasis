// Commands from the app. Source: docs/protocol.md, "Commands from the app".

import type { DecisionStatus, MergeMethod, Pushback, WorkerProvider } from "./common.ts";

export interface LineComment {
  path: string;
  line: number;
  code?: string;
  text: string;
}

export type WorkspaceSource =
  | { kind: "github"; repos: string[] }
  | { kind: "new"; repo: string }
  | { kind: "folder"; path: string };

/** Changed fields only. */
export interface WorkspaceUpdate {
  memory?: string[];
  agent_provider?: string;
  /** The lead's model id within `agent_provider`. */
  agent_model?: string;
  worker_provider?: WorkerProvider;
  /** Default worker model per CLI; changed providers only, `null` clears one (the CLI's own default). */
  worker_models?: Partial<Record<WorkerProvider, string | null>>;
  /** The lead's context limit in tokens; null clears it (full model window). */
  context_limit?: number | null;
  /** Check command per repo id; null clears it. */
  checks?: Record<string, string | null>;
}

export const REFRESH_KINDS = ["limits", "worker_clis", "prs", "balance", "repos"] as const;
export type RefreshKind = (typeof REFRESH_KINDS)[number];

export type Command =
  | { cmd: "chat.send"; args: { workspace: string; text: string; attachments?: string[] } }
  | {
      cmd: "ask.answer";
      args: {
        workspace: string;
        call: string;
        answers?: { question?: string; pick?: number; text?: string }[];
        skipped?: boolean;
      };
    }
  | { cmd: "approval.allow"; args: { task: number; call: string } }
  | { cmd: "approval.deny"; args: { task: number; call: string; note?: string } }
  | { cmd: "task.note"; args: { task: number; text: string } }
  | {
      cmd: "pr.request_changes";
      args: { pr: number; note: string; line_comments?: LineComment[]; provider?: WorkerProvider };
    }
  | { cmd: "plan.start"; args: { plan: string; version: number; model?: string } }
  | { cmd: "task.retry"; args: { task: number; note?: string; model?: string } }
  | { cmd: "task.stop"; args: { task: number } }
  | { cmd: "pr.merge"; args: { pr: number; method?: MergeMethod } }
  /** `delete_branch` also removes the worktree and the branch (local and on GitHub). Default: keep them. */
  | { cmd: "pr.close"; args: { pr: number; delete_branch?: boolean } }
  | { cmd: "session.compact"; args: { workspace: string } }
  /** The user retires or restores a decision of the workspace's decision log. Appends a `decision_updated` event. */
  | { cmd: "decision.update"; args: { workspace: string; id: string; status: DecisionStatus; note?: string } }
  | {
      cmd: "workspace.create";
      args: {
        name: string;
        source: WorkspaceSource;
        agent_provider: string;
        agent_model?: string;
        worker_provider: WorkerProvider;
      };
    }
  | { cmd: "workspace.update"; args: { workspace: string } & WorkspaceUpdate }
  | { cmd: "workspace.archive"; args: { workspace: string; workers: "stop" | "finish" } }
  | { cmd: "workspace.restore"; args: { workspace: string } }
  | { cmd: "workspace.delete"; args: { workspace: string; force?: boolean } }
  | { cmd: "repo.add"; args: { workspace: string; repo: string } }
  | { cmd: "repo.remove"; args: { workspace: string; repo: string } }
  | {
      cmd: "settings.update";
      args: {
        pushback?: Pushback;
        agent_provider?: string;
        agent_model?: string;
        worker_provider?: WorkerProvider;
        /** The lead's default context limit in tokens; null clears it (full model window). */
        context_limit?: number | null;
        /** The Mac-wide default worker model per CLI, merged per provider; null clears one. */
        worker_models?: Partial<Record<WorkerProvider, string | null>>;
        auto_rebase?: boolean;
        /** Per Mac, default 3. */
        max_workers?: number;
        /** Lets the lead merge PRs itself; default off. */
        lead_can_merge?: boolean;
        /** Remove the worktree and branch after a merge; default on. */
        delete_branch?: boolean;
        /** Send push notifications through APNs; default off. Needs an APNs key (`push.configure`). */
        push_enabled?: boolean;
        /** Tier 1 (prune) starts at this share of the context limit; default 0.5. */
        compact_prune_ratio?: number;
        /** Tier 2 (rolling summary) starts at this share; default 0.8. Must be above the prune ratio. */
        compact_summary_ratio?: number;
        /** User turns kept verbatim by both tiers; default 10. */
        compact_keep_turns?: number;
        /** `provider/model` that writes summaries; null clears it (the lead's own model). */
        compact_model?: string | null;
        /** Tell workers to keep `docs/decisions.md` in their PRs; default off. */
        decisions_export?: boolean;
      };
    }
  | { cmd: "provider.connect"; args: { provider: string } }
  | { cmd: "provider.disconnect"; args: { provider: string } }
  | { cmd: "apikey.set"; args: { provider: string; key: string } }
  | { cmd: "apikey.remove"; args: { provider: string } }
  /** The app's APNs device token, stored for the pairing that sent it. */
  | { cmd: "push.register"; args: { token: string; environment: "development" | "production" } }
  /** The Mac sets up APNs (the terminal UI sends it). `key` is the .p8 file text; it goes to the Keychain and never comes back. `remove` deletes the key and the setup. */
  | { cmd: "push.configure"; args: { key?: string; key_id?: string; team_id?: string; bundle_id?: string; sandbox?: boolean; remove?: boolean } }
  | { cmd: "pr.diff"; args: { pr: number } }
  /** Reads: the reply is an `ack`, then a `state` frame (`repo_overview`, `repo_prs`, `gh_pr`). `fresh` skips the 30 s cache. */
  | { cmd: "repo.overview"; args: { workspace: string; repo: string; fresh?: boolean } }
  | { cmd: "repo.prs"; args: { workspace: string; repo: string; state: "open" | "merged" | "closed"; cursor?: string; fresh?: boolean } }
  | { cmd: "pr.view"; args: { workspace: string; repo: string; number: number; fresh?: boolean } }
  | { cmd: "task.transcript"; args: { task: number } }
  | { cmd: "evidence.get"; args: { pr: number; item?: string } }
  | { cmd: "attachment.upload"; args: { id: string; name: string; type: string } }
  | { cmd: "device.revoke"; args: { device: string } }
  /** Re-reads data that must stay current now; default all kinds. Results arrive as `state` frames. */
  | { cmd: "refresh"; args: { what?: RefreshKind[] } }
  | { cmd: "dictation.start"; args: { id: string } }
  | { cmd: "dictation.stop"; args: { id: string } };

export type CommandName = Command["cmd"];

export type CommandArgs<C extends CommandName> = Extract<Command, { cmd: C }>["args"];

export const COMMAND_NAMES = [
  "chat.send", "ask.answer", "approval.allow", "approval.deny", "task.note", "pr.request_changes",
  "plan.start", "task.retry", "task.stop", "pr.merge", "pr.close", "session.compact", "decision.update",
  "workspace.create", "workspace.update", "workspace.archive", "workspace.restore", "workspace.delete",
  "repo.add", "repo.remove", "settings.update", "provider.connect", "provider.disconnect",
  "apikey.set", "apikey.remove", "push.register", "push.configure", "pr.diff", "repo.overview", "repo.prs", "pr.view", "task.transcript", "evidence.get",
  "attachment.upload", "device.revoke", "refresh", "dictation.start", "dictation.stop",
] as const satisfies readonly CommandName[];

/** protocol.md "Queues while away" = Yes. `attachment.upload` queues with its message. */
export const QUEUEABLE_COMMANDS: ReadonlySet<CommandName> = new Set<CommandName>([
  "chat.send",
  "ask.answer",
  "approval.allow",
  "approval.deny",
  "task.note",
  "pr.request_changes",
  "attachment.upload",
]);

export function isQueueable(cmd: CommandName): boolean {
  return QUEUEABLE_COMMANDS.has(cmd);
}
