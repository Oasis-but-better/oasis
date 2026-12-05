// Inbox commands: the app's (`inbox.*`) and the agents' (`agent.*`, run token only), and the read replies.

import { join } from "node:path";
import type { CommandArgs, CommandName, InboxAgent, Message, Workspace } from "../contract/index.ts";
import { BLOB_PUT_MAX_BYTES, isInboxAgent, type AttachmentRef } from "../contract/index.ts";
import type { CommandContext, CommandHandler } from "../core/index.ts";
import type { Store, Tx } from "../store/index.ts";
import type { BlobInfo } from "./blobs.ts";
import { BlobStore, resolveAttachment, rewriteImages } from "./blobs.ts";
import type { InboxStore } from "./store.ts";
import { AGENT_LABEL, titleOf } from "./status.ts";

type Ctx = Omit<CommandContext, "tx">;
type AnyHandler = CommandHandler<CommandName, never>;

/** What the handlers need from the runner. */
export interface RunnerApi {
  kick(thread: string, opts?: { fresh?: boolean }): void;
  stop(thread: string): void;
  noteTool(run: string, kind: "reply" | "ask"): void;
}

export interface InboxDeps {
  inbox: InboxStore;
  blobs: BlobStore;
  runner: RunnerApi;
  /** The agent's CLI is installed (used when the workspace has no explicit setting). */
  installed(agent: InboxAgent): boolean;
}

export function agentEnabled(ws: Workspace, agent: InboxAgent, installed: (a: InboxAgent) => boolean): boolean {
  return ws.agents?.[agent]?.enabled ?? installed(agent);
}

/** The run an agent connection belongs to: its token's device is `agent:<run>`. */
function runOf(deps: InboxDeps, ctx: Ctx) {
  if (ctx.source !== "agent" || !ctx.device) throw new Error("agent commands need an agent token");
  const device = ctx.store.tokenDevice(ctx.device);
  const id = device?.startsWith("agent:") ? device.slice("agent:".length) : undefined;
  const run = id ? deps.inbox.run(id) : undefined;
  if (!run || run.state !== "running") throw new Error("unknown_thread");
  return run;
}

const notAgent = (ctx: Ctx) => {
  if (ctx.source === "agent") throw new Error("this command is not for agents");
};

export function createInboxHandlers(deps: InboxDeps): AnyHandler[] {
  const { inbox, blobs, runner } = deps;

  const wsOf = (tx: Tx, id: string): Workspace => {
    const ws = tx.get<Workspace>("workspaces", id);
    if (!ws) throw new Error(`unknown workspace: ${id}`);
    return ws;
  };
  const threadOf = (id: string) => {
    const t = inbox.thread(id);
    if (!t) throw new Error("unknown_thread");
    return t;
  };

  const ownerAttachments = (refs?: AttachmentRef[]): BlobInfo[] =>
    (refs ?? []).map((a) => blobs.info(a.sha256, a.name));

  let lastPrune = 0;
  const blobPut: CommandHandler<"blob.put", undefined> = {
    cmd: "blob.put",
    apply(_tx, args, _p, ctx) {
      notAgent(ctx);
      const data = Buffer.from(args.data, "base64");
      if (data.length > BLOB_PUT_MAX_BYTES) throw new Error("attachment_too_large");
      const now = Date.now();
      if (now - lastPrune >= 60 * 60 * 1000) {
        lastPrune = now;
        blobs.pruneUnreferenced(inbox.referencedBlobs());
      }
      return { blob: blobs.putBytes(data, args.name) };
    },
  };

  const send: CommandHandler<"inbox.send", undefined> = {
    cmd: "inbox.send",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const ws = wsOf(tx, args.workspace);
      if (!isInboxAgent(args.agent) || !agentEnabled(ws, args.agent, deps.installed)) throw new Error("agent_not_enabled");
      const attachments = ownerAttachments(args.attachments);
      const title = args.text.trim() ? titleOf(args.text) : (attachments[0]?.name ?? "Attachment");
      const t = inbox.createThread({ workspace: ws.id, agent: args.agent, title, ...(args.handoff_from ? { handoffFrom: args.handoff_from } : {}) });
      const msg = inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: args.text, attachments });
      inbox.publish(tx, t.id, [msg]);
      tx.afterCommit(() => runner.kick(t.id));
      return { thread: inbox.view(t.id) };
    },
  };

  const reply: CommandHandler<"inbox.reply", undefined> = {
    cmd: "inbox.reply",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const t = threadOf(args.thread);
      const handover = args.agent !== undefined && args.agent !== t.agent;
      const attachments = ownerAttachments(args.attachments);
      const added: Message[] = [];
      if (handover) {
        const ws = wsOf(tx, t.workspace);
        if (!isInboxAgent(args.agent) || !agentEnabled(ws, args.agent, deps.installed)) throw new Error("agent_not_enabled");
        if (t.status === "queued" || t.status === "working") throw new Error("thread_busy");
        inbox.setAgent(t.id, args.agent);
        added.push(inbox.addMessage({ thread: t.id, sender: "system", kind: "note", body: `Handed over to ${AGENT_LABEL[args.agent]}` }));
      }
      added.push(inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: args.text, attachments }));
      inbox.setDone(t.id, false);
      inbox.publish(tx, t.id, added);
      const fresh = handover || args.fresh;
      tx.afterCommit(() => runner.kick(t.id, fresh ? { fresh: true } : {}));
      return { thread: inbox.view(t.id) };
    },
  };

  /** The fixed ask of a handover: the agent writes the note the target thread starts from. */
  const handoffNote: CommandHandler<"inbox.handoff_note", undefined> = {
    cmd: "inbox.handoff_note",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const t = threadOf(args.thread);
      const to = args.to.replace(/\s+/g, " ").trim();
      const text = `Write a handoff note for ${to}. The work moves to that Mac on a git branch. Do not change files. Reply with three short sections: Done, Open, Next steps.`;
      const msg = inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: text });
      inbox.setDone(t.id, false);
      inbox.publish(tx, t.id, [msg]);
      tx.afterCommit(() => runner.kick(t.id));
      return { thread: inbox.view(t.id) };
    },
  };

  const handedOver: CommandHandler<"inbox.handed_over", undefined> = {
    cmd: "inbox.handed_over",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const t = threadOf(args.thread);
      inbox.setHandoffTo(t.id, args.to);
      inbox.setDone(t.id, true);
      inbox.publish(tx, t.id);
      tx.afterCommit(() => runner.stop(t.id));
      return { thread: inbox.view(t.id) };
    },
  };

  const done: CommandHandler<"inbox.done", undefined> = {
    cmd: "inbox.done",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const t = threadOf(args.thread);
      inbox.setDone(t.id, true);
      inbox.publish(tx, t.id);
      tx.afterCommit(() => runner.stop(t.id));
      return { thread: inbox.view(t.id) };
    },
  };

  const reopen: CommandHandler<"inbox.reopen", undefined> = {
    cmd: "inbox.reopen",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const t = threadOf(args.thread);
      inbox.setDone(t.id, false);
      inbox.publish(tx, t.id);
      return { thread: inbox.view(t.id) };
    },
  };

  const forward: CommandHandler<"inbox.forward", undefined> = {
    cmd: "inbox.forward",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const src = threadOf(args.thread);
      const ws = wsOf(tx, src.workspace);
      if (!isInboxAgent(args.agent) || !agentEnabled(ws, args.agent, deps.installed)) throw new Error("agent_not_enabled");
      const t = inbox.createThread({ workspace: ws.id, agent: args.agent, title: src.title, forwardedFrom: src.id });
      const note = args.note?.trim() || `Please pick up this thread: ${src.title}`;
      const msg = inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: note });
      inbox.publish(tx, t.id, [msg]);
      tx.afterCommit(() => runner.kick(t.id, { fresh: true }));
      return { thread: inbox.view(t.id) };
    },
  };

  const read: CommandHandler<"inbox.read", undefined> = {
    cmd: "inbox.read",
    apply(tx, args, _p, ctx) {
      notAgent(ctx);
      const t = threadOf(args.thread);
      const changed = inbox.markRead(t.id).map((id) => inbox.message(id)!);
      inbox.publish(tx, t.id, changed);
      return { read: changed.length };
    },
  };

  // ---- Agent commands ----

  interface Prepared {
    infos: { source: string; info: BlobInfo }[];
  }

  /** Copies the attached files into the blob store. The paths must be inside the workspace folder or the run's out dir. */
  const prepareAttachments = (ctx: Ctx, paths: string[] | undefined): Prepared => {
    const run = runOf(deps, ctx);
    const t = threadOf(run.thread);
    const ws = ctx.store.get<Workspace>("workspaces", t.workspace);
    if (!ws) throw new Error("unknown_thread");
    const roots = [ws.folder, join(ctx.store.dataDir, "runs", run.id, "out")];
    const list = paths ?? [];
    if (list.length > 10) throw new Error("attachment_too_large");
    return { infos: list.map((p) => ({ source: p, info: blobs.put(resolveAttachment(p, roots)) })) };
  };

  const write = (tx: Tx, ctx: Ctx, markdown: string, p: Prepared, kind: "reply" | "question", prUrl?: string) => {
    const run = runOf(deps, ctx);
    const t = threadOf(run.thread);
    const already = ctx.store.db
      .prepare("SELECT 1 FROM messages WHERE run = ? AND sender = 'agent' AND kind IN ('reply','question') LIMIT 1")
      .get(run.id);
    if (already) throw new Error("already_replied");
    const ws = ctx.store.get<Workspace>("workspaces", t.workspace);
    const bySource = new Map<string, string>(p.infos.map((x) => [x.source, x.info.sha256]));
    const { body } = rewriteImages(markdown, bySource, ws?.folder);
    const msg = inbox.addMessage({
      thread: t.id, sender: "agent", agent: run.agent, kind, body, run: run.id,
      ...(prUrl ? { prUrl } : {}),
      workedMs: inbox.workedSinceOwner(t.id),
      attachments: p.infos.map((x) => x.info),
    });
    inbox.setStatus(t.id, kind === "reply" ? "replied" : "question");
    inbox.publish(tx, t.id, [msg]);
    tx.afterCommit(() => runner.noteTool(run.id, kind === "reply" ? "reply" : "ask"));
    return { message: msg.id };
  };

  const agentReply: CommandHandler<"agent.reply", Prepared> = {
    cmd: "agent.reply",
    prepare: async (args: CommandArgs<"agent.reply">, ctx) => prepareAttachments(ctx, args.attachments),
    apply: (tx, args, p, ctx) => write(tx, ctx, args.markdown, p, "reply", args.pr_url),
  };

  const agentAsk: CommandHandler<"agent.ask", Prepared> = {
    cmd: "agent.ask",
    prepare: async (args: CommandArgs<"agent.ask">, ctx) => prepareAttachments(ctx, args.attachments),
    apply: (tx, args, p, ctx) => write(tx, ctx, args.markdown, p, "question"),
  };

  const agentSearch: CommandHandler<"agent.search", undefined> = {
    cmd: "agent.search",
    apply(_tx, args, _p, ctx) {
      const run = runOf(deps, ctx);
      const t = threadOf(run.thread);
      return { hits: inbox.search(t.workspace, args.query, args.limit ?? 10) };
    },
  };

  return [blobPut, send, reply, handoffNote, handedOver, done, reopen, forward, read, agentReply, agentAsk, agentSearch] as unknown as AnyHandler[];
}

/** Answers `inbox.threads`, `inbox.thread`, `inbox.session`, `inbox.search` and `blob.read`. */
export function createInboxReader(deps: { inbox: InboxStore; blobs: BlobStore; store: Store; resumeCommand?: (agent: InboxAgent, session: string, folder: string) => string | undefined }) {
  const { inbox, blobs, store } = deps;
  const exists = (id: string) => {
    if (!inbox.thread(id)) throw new Error("unknown_thread");
  };
  return {
    threads: (a: CommandArgs<"inbox.threads">) => inbox.page(a.workspace, a.filter, a.cursor),
    thread: (a: CommandArgs<"inbox.thread">) => (exists(a.thread), inbox.threadView(a.thread)),
    session(a: CommandArgs<"inbox.session">) {
      exists(a.thread);
      const t = inbox.thread(a.thread)!;
      const folder = store.get<Workspace>("workspaces", t.workspace)?.folder ?? "";
      const resume = t.session ? deps.resumeCommand?.(t.agent, t.session, folder) : undefined;
      return inbox.sessionView(a.thread, folder, resume);
    },
    search: (a: CommandArgs<"inbox.search">) => ({ query: a.query, hits: inbox.search(a.workspace, a.query, a.limit ?? 20) }),
    blob(a: CommandArgs<"blob.read">) {
      const meta = inbox.blobMeta(a.sha256);
      if (!meta || !blobs.has(a.sha256)) throw new Error("unknown_blob");
      const offset = a.offset ?? 0;
      const c = blobs.readChunk(a.sha256, offset);
      return { sha256: a.sha256, mime: meta.mime, bytes: c.bytes, offset, data: c.data.toString("base64"), eof: c.eof };
    },
  };
}

export type { Message };
