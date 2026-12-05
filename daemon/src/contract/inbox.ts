// Inbox types: threads, messages, attachments and the agent commands. Source: docs/protocol.md (Inbox).

export type InboxAgent = "claude-code" | "antigravity";
export const INBOX_AGENTS = ["claude-code", "antigravity"] as const satisfies readonly InboxAgent[];
export const isInboxAgent = (a: unknown): a is InboxAgent => (INBOX_AGENTS as readonly unknown[]).includes(a);

export const THREAD_STATUSES = ["queued", "working", "replied", "question", "failed", "stopped"] as const;
export type ThreadStatus = (typeof THREAD_STATUSES)[number];

export const MESSAGE_SENDERS = ["owner", "agent", "system"] as const;
export type MessageSender = (typeof MESSAGE_SENDERS)[number];
export const MESSAGE_KINDS = ["ask", "reply", "question", "note"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

export const RUN_OUTCOMES = ["replied", "asked", "synthesized", "failed", "stopped", "resume_failed", "limit_hit", "interrupted"] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

export const INBOX_FILTERS = ["all", "unread", "done"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

/** Per-workspace agent switches. Missing = enabled when that CLI is installed. */
export type WorkspaceAgents = Partial<Record<InboxAgent, { enabled: boolean }>>;

/** Instructions in the brief, not enforcement (M1). Missing = both true. */
export interface Preapproved {
  checks: boolean;
  push_pr: boolean;
}

export const DEFAULT_PREAPPROVED: Preapproved = { checks: true, push_pr: true };

export const ATTACHMENT_LIMITS = { files: 10, bytes: 20 * 1024 * 1024 } as const;
export const BLOB_CHUNK_BYTES = 1024 * 1024;
/** Max raw bytes for a single `blob.put` upload (fits inside the 16 MiB WebSocket frame limit after base64). */
export const BLOB_PUT_MAX_BYTES = 10 * 1024 * 1024;
export const INBOX_PAGE = 50;
export const SNAPSHOT_THREADS_MAX = 1000;

export interface AttachmentRef {
  sha256: string;
  name?: string;
}

export interface Attachment {
  id: string;
  sha256: string;
  name: string;
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
}

export interface ThreadLast {
  sender: MessageSender;
  kind: MessageKind;
  /** Plain text, Markdown stripped, at most 140 characters. */
  preview: string;
  at: string;
}

/** A thread on another Mac: that Mac's machine id and the thread id there. */
export interface HandoffRef {
  machine: string;
  thread: string;
}

/** Live tool activity shown while a run is queued or working. */
export interface ThreadActivity {
  text: string;
  at: string;
}

export interface Thread {
  id: string;
  workspace: string;
  agent: InboxAgent;
  title: string;
  status: ThreadStatus;
  done: boolean;
  unread: number;
  last?: ThreadLast;
  activity?: ThreadActivity;
  worked_ms?: number;
  pr_url?: string;
  forwarded_from?: string;
  /** Set on a thread started by a handover: the source Mac's thread. */
  handoff_from?: HandoffRef;
  /** Set on a source thread once the work moved on: the new thread on the target Mac. */
  handoff_to?: HandoffRef;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  thread: string;
  seq: number;
  sender: MessageSender;
  agent?: InboxAgent;
  kind: MessageKind;
  body: string;
  pr_url?: string;
  worked_ms?: number;
  synthesized: boolean;
  attachments: Attachment[];
  created_at: string;
  read_at?: string;
}

export interface InboxThreadsPage {
  /** Absent when the page spans every workspace of this Mac. */
  workspace?: string;
  filter: InboxFilter;
  threads: Thread[];
  next_cursor?: string;
}

export interface InboxThreadView {
  thread: Thread;
  messages: Message[];
}

export interface InboxRunRow {
  id: string;
  state: "queued" | "running" | "ended";
  outcome?: RunOutcome;
  exit_code?: number;
  denials: string[];
  started_at?: string;
  ended_at?: string;
  log_path?: string;
}

export interface InboxSession {
  thread: Thread;
  agent: InboxAgent;
  vendor_session?: string;
  folder: string;
  resume_command?: string;
  runs: InboxRunRow[];
}

export interface BlobChunk {
  sha256: string;
  mime: string;
  bytes: number;
  offset: number;
  /** Base64, at most `BLOB_CHUNK_BYTES` decoded. */
  data: string;
  eof: boolean;
}

export interface InboxSearch {
  query: string;
  hits: SearchHit[];
}

export interface SearchHit {
  thread: string;
  workspace: string;
  title: string;
  message: string;
  sender: MessageSender;
  snippet: string;
  at: string;
}
