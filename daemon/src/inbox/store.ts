// Inbox persistence: threads, messages, attachments and runs (migration 4), and the `state` frames they cause.

import { randomUUID } from "node:crypto";
import type {
  Attachment, HandoffRef, InboxAgent, InboxFilter, InboxRunRow, InboxSession, InboxThreadView, InboxThreadsPage, Message, MessageKind, MessageSender,
  RunOutcome, SearchHit, Thread, ThreadActivity, ThreadStatus,
} from "../contract/index.ts";
import { INBOX_PAGE, SNAPSHOT_THREADS_MAX } from "../contract/index.ts";
import type { Bus, Clock } from "../core/interfaces.ts";
import type { Store, Tx } from "../store/index.ts";
import { leadPreviewOf, previewOf, sumMs } from "./status.ts";

export interface ThreadRow {
  id: string;
  workspace: string;
  agent: InboxAgent;
  title: string;
  session: string | null;
  status: ThreadStatus;
  done_at: string | null;
  forwarded_from: string | null;
  handoff_from: string | null;
  handoff_to: string | null;
  created_at: string;
  updated_at: string;
}

const parseRef = (json: string | null): HandoffRef | undefined => {
  if (!json) return undefined;
  try {
    const r = JSON.parse(json) as Partial<HandoffRef>;
    return typeof r.machine === "string" && typeof r.thread === "string" ? { machine: r.machine, thread: r.thread } : undefined;
  } catch {
    return undefined;
  }
};

export interface RunRow {
  id: string;
  thread: string;
  agent: InboxAgent;
  vendor_session: string | null;
  state: "queued" | "running" | "ended";
  outcome: RunOutcome | null;
  pid: number | null;
  exit_code: number | null;
  token_hash: string | null;
  denials: string | null;
  log_path: string | null;
  started_at: string | null;
  ended_at: string | null;
}

interface MessageRow {
  id: string;
  thread: string;
  seq: number;
  sender: MessageSender;
  agent: InboxAgent | null;
  kind: MessageKind;
  body: string;
  pr_url: string | null;
  worked_ms: number | null;
  run: string | null;
  synthesized: number;
  created_at: string;
  read_at: string | null;
}

export interface NewMessage {
  thread: string;
  sender: MessageSender;
  agent?: InboxAgent;
  kind: MessageKind;
  body: string;
  prUrl?: string;
  workedMs?: number;
  run?: string;
  synthesized?: boolean;
  attachments?: Omit<Attachment, "id">[];
}

const DAY_MS = 86_400_000;

export class InboxStore {
  private readonly activities = new Map<string, ThreadActivity>();

  constructor(
    readonly store: Store,
    private readonly clock: Clock,
    private readonly bus?: Bus,
  ) {}

  private get db() {
    return this.store.db;
  }

  private now(): string {
    return this.clock.now().toISOString();
  }

  // ---- Threads ----

  thread(id: string): ThreadRow | undefined {
    return this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as unknown as ThreadRow | undefined;
  }

  createThread(input: { workspace: string; agent: InboxAgent; title: string; forwardedFrom?: string; session?: string; handoffFrom?: HandoffRef }): ThreadRow {
    const now = this.now();
    const id = randomUUID();
    this.db
      .prepare("INSERT INTO threads (id, workspace, agent, title, session, status, forwarded_from, handoff_from, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)")
      .run(
        id, input.workspace, input.agent, this.store.scrub(input.title), input.session ?? null, input.forwardedFrom ?? null,
        input.handoffFrom ? JSON.stringify({ machine: input.handoffFrom.machine, thread: input.handoffFrom.thread }) : null, now, now,
      );
    return this.thread(id)!;
  }

  setStatus(thread: string, status: ThreadStatus): void {
    if (status !== "queued" && status !== "working") this.activities.delete(thread);
    this.db.prepare("UPDATE threads SET status = ?, updated_at = ? WHERE id = ?").run(status, this.now(), thread);
  }

  setActivity(thread: string, text: string): void {
    this.activities.set(thread, { text, at: this.now() });
  }

  clearActivity(thread: string): void {
    this.activities.delete(thread);
  }

  setSession(thread: string, session: string | null): void {
    this.db.prepare("UPDATE threads SET session = ? WHERE id = ?").run(session, thread);
  }

  setAgent(thread: string, agent: InboxAgent): void {
    this.db.prepare("UPDATE threads SET agent = ?, session = NULL, updated_at = ? WHERE id = ?").run(agent, this.now(), thread);
  }

  setDone(thread: string, done: boolean): void {
    this.db.prepare("UPDATE threads SET done_at = ?, updated_at = ? WHERE id = ?").run(done ? this.now() : null, this.now(), thread);
  }

  setHandoffTo(thread: string, to: HandoffRef): void {
    this.db.prepare("UPDATE threads SET handoff_to = ?, updated_at = ? WHERE id = ?").run(JSON.stringify({ machine: to.machine, thread: to.thread }), this.now(), thread);
  }

  /** A run of a thread in this workspace is `queued` or `running`. */
  hasActiveRun(workspace: string): boolean {
    return this.db
      .prepare("SELECT 1 FROM runs r JOIN threads t ON t.id = r.thread WHERE t.workspace = ? AND r.state IN ('queued','running') LIMIT 1")
      .get(workspace) !== undefined;
  }

  /** The thread as the app sees it. */
  view(id: string): Thread {
    const t = this.thread(id);
    if (!t) throw new Error("unknown_thread");
    return this.project(t);
  }

  private project(t: ThreadRow): Thread {
    const unread = (this.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE thread = ? AND sender != 'owner' AND read_at IS NULL")
      .get(t.id) as { n: number }).n;
    const last = this.db.prepare("SELECT sender, kind, body, created_at FROM messages WHERE thread = ? ORDER BY seq DESC LIMIT 1").get(t.id) as
      | Pick<MessageRow, "sender" | "kind" | "body" | "created_at">
      | undefined;
    const agentMsg = this.db
      .prepare("SELECT worked_ms FROM messages WHERE thread = ? AND sender = 'agent' AND worked_ms IS NOT NULL ORDER BY seq DESC LIMIT 1")
      .get(t.id) as { worked_ms: number } | undefined;
    const pr = this.db.prepare("SELECT pr_url FROM messages WHERE thread = ? AND pr_url IS NOT NULL ORDER BY seq DESC LIMIT 1").get(t.id) as
      | { pr_url: string }
      | undefined;
    const activity = t.status === "queued" || t.status === "working" ? this.activities.get(t.id) : undefined;
    return {
      id: t.id,
      workspace: t.workspace,
      agent: t.agent,
      title: t.title,
      status: t.status,
      done: t.done_at !== null,
      unread,
      ...(last ? { last: { sender: last.sender, kind: last.kind, preview: leadPreviewOf(last.body), at: last.created_at } } : {}),
      ...(activity ? { activity } : {}),
      ...(agentMsg ? { worked_ms: agentMsg.worked_ms } : {}),
      ...(pr ? { pr_url: pr.pr_url } : {}),
      ...(t.forwarded_from ? { forwarded_from: t.forwarded_from } : {}),
      ...(parseRef(t.handoff_from) ? { handoff_from: parseRef(t.handoff_from)! } : {}),
      ...(parseRef(t.handoff_to) ? { handoff_to: parseRef(t.handoff_to)! } : {}),
      created_at: t.created_at,
      updated_at: t.updated_at,
    };
  }

  /** Not done, plus done ones updated in the last 7 days, at most 1000, newest first. */
  snapshotThreads(): Thread[] {
    const since = new Date(this.clock.now().getTime() - 7 * DAY_MS).toISOString();
    const rows = this.db
      .prepare("SELECT * FROM threads WHERE done_at IS NULL OR updated_at >= ? ORDER BY updated_at DESC, id DESC LIMIT ?")
      .all(since, SNAPSHOT_THREADS_MAX) as unknown as ThreadRow[];
    return rows.map((r) => this.project(r));
  }

  /** `all` = threads not done. `unread` = any thread with an unread agent or system message. `done` = done threads. Newest first. */
  page(workspace: string | undefined, filter: InboxFilter, cursor?: string): InboxThreadsPage {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (workspace !== undefined) {
      where.push("workspace = ?");
      args.push(workspace);
    }
    if (filter === "all") where.push("done_at IS NULL");
    if (filter === "done") where.push("done_at IS NOT NULL");
    if (filter === "unread") where.push("EXISTS (SELECT 1 FROM messages m WHERE m.thread = threads.id AND m.sender != 'owner' AND m.read_at IS NULL)");
    if (cursor) {
      const [at, id] = cursor.split("|");
      if (at && id) {
        where.push("(updated_at < ? OR (updated_at = ? AND id < ?))");
        args.push(at, at, id);
      }
    }
    const rows = this.db
      .prepare(`SELECT * FROM threads ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, id DESC LIMIT ?`)
      .all(...args, INBOX_PAGE + 1) as unknown as ThreadRow[];
    const more = rows.length > INBOX_PAGE;
    const slice = more ? rows.slice(0, INBOX_PAGE) : rows;
    const lastRow = slice[slice.length - 1];
    return {
      ...(workspace !== undefined ? { workspace } : {}),
      filter,
      threads: slice.map((r) => this.project(r)),
      ...(more && lastRow ? { next_cursor: `${lastRow.updated_at}|${lastRow.id}` } : {}),
    };
  }

  // ---- Messages ----

  addMessage(m: NewMessage): Message {
    const id = randomUUID();
    const now = this.now();
    const body = this.store.scrub(m.body);
    const seq = ((this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM messages WHERE thread = ?").get(m.thread) as { s: number }).s) + 1;
    this.db
      .prepare(
        `INSERT INTO messages (id, thread, seq, sender, agent, kind, body, pr_url, worked_ms, run, synthesized, created_at, read_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, m.thread, seq, m.sender, m.agent ?? null, m.kind, body, m.prUrl ? this.store.scrub(m.prUrl) : null, m.workedMs ?? null, m.run ?? null, m.synthesized ? 1 : 0, now, m.sender === "owner" ? now : null);
    for (const a of m.attachments ?? []) {
      this.db
        .prepare("INSERT INTO attachments (id, message, sha256, name, mime, bytes, width, height) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), id, a.sha256, a.name, a.mime, a.bytes, a.width ?? null, a.height ?? null);
    }
    this.db.prepare("UPDATE threads SET updated_at = ? WHERE id = ?").run(now, m.thread);
    return this.message(id)!;
  }

  /** All blob sha256s referenced by at least one message attachment. */
  referencedBlobs(): Set<string> {
    const rows = this.db.prepare("SELECT DISTINCT sha256 FROM attachments").all() as { sha256: string }[];
    return new Set(rows.map((r) => r.sha256));
  }

  message(id: string): Message | undefined {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as unknown as MessageRow | undefined;
    return r ? this.projectMessage(r) : undefined;
  }

  messages(thread: string): Message[] {
    const rows = this.db.prepare("SELECT * FROM messages WHERE thread = ? ORDER BY seq").all(thread) as unknown as MessageRow[];
    return rows.map((r) => this.projectMessage(r));
  }

  private projectMessage(r: MessageRow): Message {
    const attachments = this.db
      .prepare("SELECT id, sha256, name, mime, bytes, width, height FROM attachments WHERE message = ? ORDER BY rowid")
      .all(r.id) as unknown as (Attachment & { width: number | null; height: number | null })[];
    return {
      id: r.id,
      thread: r.thread,
      seq: r.seq,
      sender: r.sender,
      ...(r.agent ? { agent: r.agent } : {}),
      kind: r.kind,
      body: r.body,
      ...(r.pr_url ? { pr_url: r.pr_url } : {}),
      ...(r.worked_ms !== null ? { worked_ms: r.worked_ms } : {}),
      synthesized: r.synthesized === 1,
      attachments: attachments.map((a) => ({
        id: a.id, sha256: a.sha256, name: a.name, mime: a.mime, bytes: a.bytes,
        ...(a.width !== null ? { width: a.width } : {}),
        ...(a.height !== null ? { height: a.height } : {}),
      })),
      created_at: r.created_at,
      ...(r.read_at ? { read_at: r.read_at } : {}),
    };
  }

  /** Marks every message of the thread read. Returns the ids that changed. */
  markRead(thread: string): string[] {
    const ids = (this.db.prepare("SELECT id FROM messages WHERE thread = ? AND read_at IS NULL").all(thread) as { id: string }[]).map((r) => r.id);
    if (ids.length) this.db.prepare("UPDATE messages SET read_at = ? WHERE thread = ? AND read_at IS NULL").run(this.now(), thread);
    return ids;
  }

  /** An attachment row with this blob exists: only such blobs may be read by the app. */
  blobReferenced(sha256: string): boolean {
    return this.db.prepare("SELECT 1 FROM attachments WHERE sha256 = ? LIMIT 1").get(sha256) !== undefined;
  }

  blobMeta(sha256: string): { mime: string; bytes: number } | undefined {
    return this.db.prepare("SELECT mime, bytes FROM attachments WHERE sha256 = ? LIMIT 1").get(sha256) as { mime: string; bytes: number } | undefined;
  }

  /** `LIKE` over message bodies and thread titles of one workspace, or of all when `workspace` is omitted. Newest first. */
  search(workspace: string | undefined, query: string, limit = 10): SearchHit[] {
    const like = `%${query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT t.id AS thread, t.workspace, t.title, m.id AS message, m.sender, m.body, m.created_at
         FROM messages m JOIN threads t ON t.id = m.thread
         WHERE (? IS NULL OR t.workspace = ?) AND (m.body LIKE ? ESCAPE '\\' OR t.title LIKE ? ESCAPE '\\')
         ORDER BY m.created_at DESC LIMIT ?`,
      )
      .all(workspace ?? null, workspace ?? null, like, like, limit) as unknown as { thread: string; workspace: string; title: string; message: string; sender: MessageSender; body: string; created_at: string }[];
    return rows.map((r) => {
      const i = r.body.toLowerCase().indexOf(query.toLowerCase());
      const from = Math.max(0, i - 60);
      return {
        thread: r.thread, workspace: r.workspace, title: r.title, message: r.message, sender: r.sender, at: r.created_at,
        snippet: previewOf(r.body.slice(from, from + 200)),
      };
    });
  }

  // ---- Runs ----

  createRun(thread: string, agent: InboxAgent, state: "queued" | "running" = "queued"): RunRow {
    const id = randomUUID();
    this.db.prepare("INSERT INTO runs (id, thread, agent, state) VALUES (?, ?, ?, ?)").run(id, thread, agent, state);
    return this.run(id)!;
  }

  run(id: string): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as unknown as RunRow | undefined;
  }

  startRun(id: string, f: { pid: number | null; tokenHash: string; logPath: string }): void {
    this.db
      .prepare("UPDATE runs SET state = 'running', pid = ?, token_hash = ?, log_path = ?, started_at = ? WHERE id = ?")
      .run(f.pid, f.tokenHash, f.logPath, this.now(), id);
  }

  setRunSession(id: string, session: string): void {
    this.db.prepare("UPDATE runs SET vendor_session = ? WHERE id = ?").run(session, id);
  }

  setRunDenials(id: string, denials: string[]): void {
    this.db.prepare("UPDATE runs SET denials = ? WHERE id = ?").run(JSON.stringify(denials), id);
  }

  endRun(id: string, outcome: RunOutcome, exitCode: number | null): void {
    this.db.prepare("UPDATE runs SET state = 'ended', outcome = ?, exit_code = ?, ended_at = ?, token_hash = NULL WHERE id = ?").run(outcome, exitCode, this.now(), id);
  }

  runningRuns(): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE state != 'ended' ORDER BY rowid").all() as unknown as RunRow[];
  }

  runsOf(thread: string): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE thread = ? ORDER BY rowid").all(thread) as unknown as RunRow[];
  }

  /** Milliseconds of run time since the owner's last message, the current run counted up to now. */
  workedSinceOwner(thread: string): number {
    const lastOwner = this.db.prepare("SELECT created_at FROM messages WHERE thread = ? AND sender = 'owner' ORDER BY seq DESC LIMIT 1").get(thread) as
      | { created_at: string }
      | undefined;
    const runs = this.db
      .prepare("SELECT started_at, ended_at FROM runs WHERE thread = ? AND started_at IS NOT NULL AND started_at >= ?")
      .all(thread, lastOwner?.created_at ?? "") as { started_at: string; ended_at: string | null }[];
    const nowMs = this.clock.now().getTime();
    return sumMs(runs.map((r) => (r.ended_at ? Date.parse(r.ended_at) : nowMs) - Date.parse(r.started_at)));
  }

  // ---- Reads and frames ----

  threadView(id: string): InboxThreadView {
    return { thread: this.view(id), messages: this.messages(id) };
  }

  sessionView(id: string, folder: string, resumeCommand?: string): InboxSession {
    const t = this.thread(id);
    if (!t) throw new Error("unknown_thread");
    const runs: InboxRunRow[] = this.runsOf(id).map((r) => ({
      id: r.id,
      state: r.state,
      ...(r.outcome ? { outcome: r.outcome } : {}),
      ...(r.exit_code !== null ? { exit_code: r.exit_code } : {}),
      denials: r.denials ? (JSON.parse(r.denials) as string[]) : [],
      ...(r.started_at ? { started_at: r.started_at } : {}),
      ...(r.ended_at ? { ended_at: r.ended_at } : {}),
      ...(r.log_path ? { log_path: r.log_path } : {}),
    }));
    return {
      thread: this.project(t),
      agent: t.agent,
      ...(t.session ? { vendor_session: t.session } : {}),
      folder,
      ...(resumeCommand ? { resume_command: resumeCommand } : {}),
      runs,
    };
  }

  /** Emits a `thread` frame (and `message` frames) once the surrounding transaction commits. */
  publish(tx: Tx | undefined, thread: string, messages: Message[] = []): void {
    const emit = () => {
      if (!this.bus || !this.thread(thread)) return;
      this.bus.emit("state", { entity: "thread", id: thread, value: this.view(thread) });
      for (const m of messages) this.bus.emit("state", { entity: "message", id: m.id, value: this.message(m.id) ?? m });
    };
    if (tx) tx.afterCommit(emit);
    else emit();
  }
}
