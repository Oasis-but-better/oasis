// Commands from the app. Source: docs/protocol.md, "Commands from the app".

import type { MergeMethod, Pushback, WorkerProvider } from "./common.ts";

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
  /** The lead's context limit in tokens; null clears it (full model window). */
  context_limit?: number | null;
  /** Check command per repo id; null clears it. */
  checks?: Record<string, string | null>;
}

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
  | { cmd: "plan.start"; args: { plan: string; version: number } }
  | { cmd: "task.retry"; args: { task: number; note?: string } }
  | { cmd: "task.stop"; args: { task: number } }
  | { cmd: "pr.merge"; args: { pr: number; method?: MergeMethod } }
  | { cmd: "pr.close"; args: { pr: number } }
  | { cmd: "session.compact"; args: { workspace: string } }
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
        auto_rebase?: boolean;
        /** Per Mac, default 3. */
        max_workers?: number;
        /** Lets the lead merge PRs itself; default off. */
        lead_can_merge?: boolean;
      };
    }
  | { cmd: "provider.connect"; args: { provider: string } }
  | { cmd: "provider.disconnect"; args: { provider: string } }
  | { cmd: "apikey.set"; args: { provider: string; key: string } }
  | { cmd: "apikey.remove"; args: { provider: string } }
  | { cmd: "pr.diff"; args: { pr: number } }
  | { cmd: "task.transcript"; args: { task: number } }
  | { cmd: "evidence.get"; args: { pr: number; item?: string } }
  | { cmd: "attachment.upload"; args: { id: string; name: string; type: string } }
  | { cmd: "device.revoke"; args: { device: string } }
  | { cmd: "dictation.start"; args: { id: string } }
  | { cmd: "dictation.stop"; args: { id: string } };

export type CommandName = Command["cmd"];

export type CommandArgs<C extends CommandName> = Extract<Command, { cmd: C }>["args"];

export const COMMAND_NAMES = [
  "chat.send", "ask.answer", "approval.allow", "approval.deny", "task.note", "pr.request_changes",
  "plan.start", "task.retry", "task.stop", "pr.merge", "pr.close", "session.compact",
  "workspace.create", "workspace.update", "workspace.archive", "workspace.restore", "workspace.delete",
  "repo.add", "repo.remove", "settings.update", "provider.connect", "provider.disconnect",
  "apikey.set", "apikey.remove", "pr.diff", "task.transcript", "evidence.get",
  "attachment.upload", "device.revoke", "dictation.start", "dictation.stop",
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
