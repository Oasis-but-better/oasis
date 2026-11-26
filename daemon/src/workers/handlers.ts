// Command handlers owned by stream E: approval.allow, approval.deny, task.note, task.retry, task.stop,
// pr.request_changes, task.revert, and for live runtimes task.approve, task.deny, task.steer, task.interrupt. Side effects (running the allowed command, stopping a process) happen in `prepare`;
// `apply` writes events and state in the command's transaction and resumes the worker after commit.

import type { CommandArgs, CommandName, LineComment, PullRequest } from "../contract/index.ts";
import type { CommandHandler } from "../core/index.ts";
import { CommandRefused } from "../core/refusal.ts";
import type { WorkerManager } from "./manager.ts";
import { checkModel } from "./model.ts";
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

export function createWorkerHandlers(deps: {
  manager: WorkerManager;
  /** After an approval is answered: lets the lead close its paused `request_approval` card. */
  onApprovalAnswered?: (task: number, text: string, ok: boolean) => void;
  /** Paste guard (daemon/environment.md): user text that looks like a secret never reaches a worker or the log. */
  guard?: (text: string) => { name_hint: string } | null;
}): CommandHandler<CommandName, never>[] {
  const m = deps.manager;
  const guard = (...texts: (string | undefined)[]) => {
    for (const t of texts) {
      const hit = t ? deps.guard?.(t) : null;
      if (hit) throw new CommandRefused("looks_like_secret", { name_hint: hit.name_hint });
    }
  };

  const allow: CommandHandler<"approval.allow", Ran & { call: string }> = {
    cmd: "approval.allow",
    async prepare(args: CommandArgs<"approval.allow">) {
      const call = m.resolveApproval(args.task, args.call);
      const command = m.approvalCommand(args.task, call);
      return { call, command, ...(await m.runAllowed(args.task, command, call)) };
    },
    apply(tx, args, ran) {
      const out = truncate(ran.output, 6000);
      const text = `The user allowed this command once and the daemon ran it: ${ran.command}\nExit code: ${ran.code ?? "?"}\n${out}\nContinue with the task.`;
      m.answerApproval(
        tx, args.task,
        [
          { type: "tool_call", kind: "bash", target: ran.command, vendor_tool: "oasis.allow_once", call: ran.call },
          { type: "tool_result", ok: ran.code === 0, summary: `exit ${ran.code ?? "?"} (allowed once)`, ...(out ? { output: out } : {}), call: ran.call },
          { type: "message", role: "user", text },
        ],
        text,
      );
      tx.afterCommit(() => deps.onApprovalAnswered?.(args.task, `The user allowed it once. Exit code ${ran.code ?? "?"}. The worker continues.`, true));
      return { ok: ran.code === 0, code: ran.code };
    },
  };

  const deny: CommandHandler<"approval.deny", string> = {
    cmd: "approval.deny",
    async prepare(args: CommandArgs<"approval.deny">) {
      guard(args.note);
      return m.approvalCommand(args.task, m.resolveApproval(args.task, args.call));
    },
    apply(tx, args, command) {
      const text = args.note?.trim()
        ? args.note.trim()
        : `The user denied this command: ${command}. Find another way, or stop and say what you could not do.`;
      m.answerApproval(tx, args.task, [{ type: "message", role: "user", text }], text);
      tx.afterCommit(() => deps.onApprovalAnswered?.(args.task, `The user denied it.${args.note?.trim() ? ` Their note: ${args.note.trim()}` : ""}`, false));
      return { ok: true };
    },
  };

  const note: CommandHandler<"task.note", undefined> = {
    cmd: "task.note",
    apply(tx, args) {
      guard(args.text);
      tx.appendEvent(`worker:${args.task}`, { type: "message", role: "user", text: args.text });
      tx.afterCommit(() => m.resume(args.task, args.text));
      return { ok: true };
    },
  };

  const retry: CommandHandler<"task.retry", undefined> = {
    cmd: "task.retry",
    apply(tx, args) {
      if (args.model !== undefined) checkModel(args.model); // refuse a bad id before anything is written
      guard(args.note);
      if (args.note) tx.appendEvent(`worker:${args.task}`, { type: "message", role: "user", text: args.note });
      tx.afterCommit(() => m.retry(args.task, args.note, args.model, args.permission));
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
      guard(args.note, ...(args.line_comments ?? []).map((c) => c.text));
      const pr = tx.get<PullRequest>("prs", String(args.pr));
      if (!pr) throw new Error(`unknown pr: ${args.pr}`);
      if (pr.state !== "open") throw new Error(`pr ${pr.id} is ${pr.state}, not open`);
      m.requestChangesIn(tx, pr.task, pr.id, formatChangeRequest(args.note, args.line_comments), args.provider);
      return { ok: true };
    },
  };

  const revert: CommandHandler<"task.revert", { run: number; saved: string }> = {
    cmd: "task.revert",
    async prepare(args: CommandArgs<"task.revert">, ctx) {
      return m.revert(args.task, args.run, ctx.source);
    },
    apply(_tx, _args, r) {
      return { ok: true, run: r.run, saved: r.saved };
    },
  };

  // Live runtimes only (worker_capabilities: approvals, steer, interrupt). The vendor gets the answer in `prepare`;
  // the manager logs it. A runtime that lacks the feature refuses the command.
  const approve: CommandHandler<"task.approve", undefined> = {
    cmd: "task.approve",
    async prepare(args: CommandArgs<"task.approve">) {
      await m.approve(args.task, args.request, args.scope ?? "once");
    },
    apply() {
      return { ok: true };
    },
  };

  const denyRequest: CommandHandler<"task.deny", undefined> = {
    cmd: "task.deny",
    async prepare(args: CommandArgs<"task.deny">) {
      guard(args.note);
      await m.deny(args.task, args.request, args.note);
    },
    apply() {
      return { ok: true };
    },
  };

  const steer: CommandHandler<"task.steer", boolean> = {
    cmd: "task.steer",
    async prepare(args: CommandArgs<"task.steer">) {
      if (!args.text.trim()) throw new Error("task.steer needs text");
      guard(args.text);
      return m.steer(args.task, args.text);
    },
    apply(_tx, _args, live) {
      return { ok: true, live };
    },
  };

  const interrupt: CommandHandler<"task.interrupt", undefined> = {
    cmd: "task.interrupt",
    async prepare(args: CommandArgs<"task.interrupt">, ctx) {
      await m.interrupt(args.task, ctx.source);
    },
    apply() {
      return { ok: true };
    },
  };

  return [allow, deny, note, retry, stop, requestChanges, revert, approve, denyRequest, steer, interrupt] as unknown as CommandHandler<CommandName, never>[];
}
