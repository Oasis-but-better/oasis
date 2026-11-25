// The seams between build streams. Streams implement or consume these and touch nothing else of each other.

import type {
  Command, CommandArgs, CommandName, EventBody, LogEvent, PermissionMode, PlanLimit, SessionId, StateFrame, WorkerEvent,
  WorkerProvider,
} from "../contract/index.ts";
import type { Store, Tx } from "../store/index.ts";

/** Injectable time. Everything that reads the time takes one. */
export interface Clock {
  now(): Date;
}

/** Typed in-process pub/sub between modules. `on` returns an unsubscribe function. */
export interface Bus<M extends Record<string, unknown> = BusTopics> {
  on<K extends keyof M>(topic: K, handler: (payload: M[K]) => void): () => void;
  emit<K extends keyof M>(topic: K, payload: M[K]): void;
}

export interface BusTopics extends Record<string, unknown> {
  /** A line was appended to a session log. The server streams it to the app. */
  event: LogEvent;
  /** An entity changed. The server sends it as a `state` frame. */
  state: Pick<StateFrame, "entity" | "id" | "value">;
  /** A worker's events, already mapped by its adapter. */
  worker: { task: number; event: WorkerEvent };
  /** Streamed text of the lead's reply. Ephemeral: never stored. The server sends it as a `delta` frame. */
  delta: { session: SessionId; turn: number; text: string };
}

// ---- Workers (stream E) ----

export interface WorkerStartSpec {
  task: number;
  /** Absolute path of the task's git worktree. */
  cwd: string;
  /** The lead's brief. */
  brief: string;
  /** Secrets as environment variables only, never in the brief. */
  env: Record<string, string>;
  contextLimit?: number;
  /** The model flag value for this CLI. Absent = no flag. */
  model?: string;
  /** What the worker may do without asking. Absent = `auto`. Runtimes without live approvals ignore it. */
  permission?: PermissionMode;
  /** Reasoning effort, for runtimes that take one. Absent = the CLI's default. */
  effort?: string;
}

export interface WorkerAdapter {
  readonly provider: WorkerProvider;
  start(spec: WorkerStartSpec): Promise<void>;
  /** Continue the task with a new message (resume). */
  send(task: number, message: string): Promise<void>;
  stop(task: number): Promise<void>;
  /** The vendor stream mapped to worker events. Ends when the worker ends. */
  events(task: number): AsyncIterable<WorkerEvent>;
  readLimits(): Promise<PlanLimit[]>;
}

/** Reads one provider account's plan windows (stream E). */
export interface LimitReader {
  readonly provider: WorkerProvider;
  read(): Promise<PlanLimit[]>;
}

// ---- Lead agent tools (streams C and D) ----

export type ToolEffect = "readOnly" | "changesState" | "needsUser";

export interface ToolContext {
  workspace: string;
  session: SessionId;
  /** The model's call id. */
  call: string;
  store: Store;
  clock: Clock;
  signal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  /** Short text for the chat row and the log. */
  preview: string;
  /** Full output; the loop spills it to a blob when large. */
  output?: string;
}

export interface LeadTool<I = unknown> {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the input. */
  readonly schema: Record<string, unknown>;
  /** readOnly collapses into the tools row; changesState gets its own row; needsUser pauses the turn. */
  readonly effect: ToolEffect;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

// ---- Commands from the app (stream B routes, others handle) ----

export interface CommandContext {
  /** Present only inside `apply`: writes through it are atomic with the command id. */
  tx: Tx;
  store: Store;
  clock: Clock;
  bus: Bus;
  /** Which client sent the command: "tui" for the terminal, "ios" otherwise. Absent for daemon-internal calls. */
  source?: string;
  /** Hash of the pairing token the command came in on. Absent for daemon-internal calls. */
  device?: string;
}

/**
 * Two phases, because a transaction cannot wait on a promise:
 * `prepare` runs first, outside any transaction, and may be async (git, network, spawning a worker).
 * `apply` runs inside `store.runCommand`, is synchronous, and does all the writes through `tx`.
 * `apply`'s return value is cached under the command id and sent back in the ack.
 * A duplicate command id skips `apply` (the router should skip `prepare` too, by checking
 * `store.getCommandResult(id)` first).
 */
export interface CommandHandler<C extends CommandName = CommandName, P = undefined> {
  readonly cmd: C;
  prepare?(args: CommandArgs<C>, ctx: Omit<CommandContext, "tx">): Promise<P>;
  apply(tx: Tx, args: CommandArgs<C>, prepared: P, ctx: Omit<CommandContext, "tx">): unknown;
}

export type { Command, EventBody };
