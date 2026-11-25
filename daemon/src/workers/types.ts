// Types shared inside stream E.

import type { ApprovalScope, PermissionMode, PlanLimit, WorkerCapabilities, WorkerEvent, WorkerProvider } from "../contract/index.ts";
import type { Clock, WorkerAdapter, WorkerStartSpec } from "../core/index.ts";
import type { ProcessRunner } from "./process.ts";
import type { BlobWriter } from "./util.ts";

/** A command the vendor's sandbox or command policy refused, and the worker gave up on. */
export interface Blocked {
  command: string;
  /** What the vendor said (truncated). */
  reason: string;
  call?: string;
  /** Other commands the worker tried before giving up. */
  tried?: string[];
}

/** What one run of a vendor CLI came to. The manager decides the task's next state from this. */
export interface RunOutcome {
  /** The stream reached its own end marker (Claude `result`, Codex `turn.completed`, ACP prompt result). */
  finished: boolean;
  /** The worker's closing summary. */
  summary: string;
  blocked: Blocked[];
  /** The adapter emitted a `provider_error` (login, limit) or `error`. */
  failed: boolean;
  /** `provider_error` code when `failed`: "auth", "rate_limit", "exit", ... */
  failure?: string;
  /** Set when the run ended because `stop` or `interrupt` was called. */
  stopped: boolean;
  /** The run ended because `interrupt` was called; the vendor session stays open. */
  interrupted?: boolean;
}

/** Turns one vendor's stream into worker events. Pure apart from the optional blob writer. */
export interface LineMapper {
  map(line: string): WorkerEvent[];
  /** The process ended: flush anything buffered, emit the approval for a blocked command. */
  end(): WorkerEvent[];
  sessionId(): string | undefined;
  outcome(): Omit<RunOutcome, "stopped">;
  /** Plan windows seen in the stream so far. */
  limits(): PlanLimit[];
}

export interface AdapterDeps {
  run: ProcessRunner;
  /** Folder for raw vendor logs and per-task settings files. */
  rawDir: string;
  /** Override the binary (tests pass `node` with `prefixArgs` for the fake CLI). */
  bin?: string;
  prefixArgs?: string[];
  /** Current secret values, scrubbed from raw logs. */
  secrets?: () => readonly string[];
  putBlob?: BlobWriter;
  clock?: Clock;
}

/** A WorkerAdapter that can also report how a run ended. */
export interface WorkerRunAdapter extends WorkerAdapter {
  /** Resolves when the task's current run (start or send) has ended. */
  result(task: number): Promise<RunOutcome>;
  /** Path of the raw vendor log of the task's latest run. */
  rawLog(task: number): string | undefined;
  /** The vendor's own session id, once known. Handoff and resume use it. */
  sessionId(task: number): string | undefined;
  /** After a daemon restart: take up the task's earlier vendor session, so the next `send` resumes it. Absent = cannot (the task starts again). */
  restore?(spec: WorkerStartSpec, session: string): void;
  /** Change the model for the task's next run (a retry with another model). Absent = the CLI's default. */
  setModel?(task: number, model: string | undefined): void;
  /** What this adapter can do now (`worker_capabilities`). */
  capabilities(): WorkerCapabilities;
  /** Change the permission mode for the task's next session or turn. */
  setPermission?(task: number, mode: PermissionMode): void;
  /** Send a message into the running turn. Throws when no turn is running. */
  steer?(task: number, text: string): Promise<void>;
  /** End the running turn; the vendor session stays open. The run ends with `stopped` and `interrupted`. */
  interrupt?(task: number): Promise<void>;
  /** Answer a live runtime request (`approval_request`). */
  respond?(task: number, request: string, answer: RuntimeAnswer): Promise<void>;
}

/** The user's answer to a runtime request. */
export type RuntimeAnswer =
  | { decision: "approve"; scope: ApprovalScope }
  | { decision: "deny"; note?: string };

export type { WorkerProvider };
