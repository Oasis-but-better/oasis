// Command handlers owned by stream E: approval.allow, approval.deny, task.note, task.retry, task.stop,
// pr.request_changes. Side effects (running the allowed command, stopping a process) happen in `prepare`;
// `apply` writes events and state in the command's transaction and resumes the worker after commit.

import type { CommandArgs, CommandName, LineComment, PullRequest } from "../contract/index.ts";
import type { CommandHandler } from "../core/index.ts";
import type { WorkerManager } from "./manager.ts";
import { truncate } from "./util.ts";

export function formatChangeRequest(note: string, comments: readonly LineComment[] = []): string {
  if (comments.length === 0) return note;
  const lines = comments.map((c) => `- ${c.path}:${c.line}${c.code ? ` (\`${c.code}\`)` : ""}: ${c.text}`);
  return `${note}\n\nLine comments:\n${lines.join("\n")}`;
}

interface Ran {
  command: string;
  code: number | null;
  output: string;
}

export function createWorkerHandlers(deps: { manager: WorkerManager }): CommandHandler<CommandName, never>[] {
  const m = deps.manager;

  const allow: CommandHandler<"approval.allow", Ran> = {
    cmd: "approval.allow",
    async prepare(args: CommandArgs<"approval.allow">) {
      const command = m.approvalCommand(args.task, args.call);
      return { command, ...(await m.runAllowed(args.task, command, args.call)) };
    },
    apply(tx, args, ran) {
      const out = truncate(ran.output, 6000);
      const text = `The user allowed this command once and the daemon ran it: ${ran.command}\nExit code: ${ran.code ?? "?"}\n${out}\nContinue with the task.`;
      m.answerApproval(
        tx, args.task,
        [
          { type: "tool_call", kind: "bash", target: ran.command, vendor_tool: "oasis.allow_once", call: args.call },
          { type: "tool_result", ok: ran.code === 0, summary: `exit ${ran.code ?? "?"} (allowed once)`, ...(out ? { output: out } : {}), call: args.call },
          { type: "message", role: "user", text },
        ],
        text,
      );
      return { ok: ran.code === 0, code: ran.code };
    },
  };

  const deny: CommandHandler<"approval.deny", string> = {
    cmd: "approval.deny",
    async prepare(args: CommandArgs<"approval.deny">) {
      return m.approvalCommand(args.task, args.call);
    },
    apply(tx, args, command) {
      const text = args.note?.trim()
        ? args.note.trim()
        : `The user denied this command: ${command}. Find another way, or stop and say what you could not do.`;
      m.answerApproval(tx, args.task, [{ type: "message", role: "user", text }], text);
      return { ok: true };
    },
  };

  const note: CommandHandler<"task.note", undefined> = {
    cmd: "task.note",
    apply(tx, args) {
      tx.appendEvent(`worker:${args.task}`, { type: "message", role: "user", text: args.text });
      tx.afterCommit(() => m.resume(args.task, args.text));
      return { ok: true };
    },
  };

  const retry: CommandHandler<"task.retry", undefined> = {
    cmd: "task.retry",
    apply(tx, args) {
      if (args.note) tx.appendEvent(`worker:${args.task}`, { type: "message", role: "user", text: args.note });
      tx.afterCommit(() => m.retry(args.task, args.note));
      return { ok: true };
    },
  };

  const stop: CommandHandler<"task.stop", undefined> = {
    cmd: "task.stop",
    async prepare(args: CommandArgs<"task.stop">) {
      await m.stopTask(args.task);
    },
    apply() {
      return { ok: true };
    },
  };

  const requestChanges: CommandHandler<"pr.request_changes", undefined> = {
    cmd: "pr.request_changes",
    apply(tx, args) {
      const pr = tx.get<PullRequest>("prs", String(args.pr));
      if (!pr) throw new Error(`unknown pr: ${args.pr}`);
      if (pr.state !== "open") throw new Error(`pr ${pr.id} is ${pr.state}, not open`);
      m.requestChangesIn(tx, pr.task, pr.id, formatChangeRequest(args.note, args.line_comments), args.provider);
      return { ok: true };
    },
  };

  return [allow, deny, note, retry, stop, requestChanges] as unknown as CommandHandler<CommandName, never>[];
}
