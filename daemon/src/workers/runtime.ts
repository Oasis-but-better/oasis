// One interface for every live agent runtime (daemon/workers.md, "Runtimes"): the Claude Agent SDK, Codex app-server,
// and any ACP agent. A runtime opens a vendor session, runs turns on it, takes a message mid-turn (steer), ends a turn
// (interrupt), answers the vendor's own permission requests, and resumes a vendor session by id. Everything it sees
// comes out as one stream of `RuntimeEvent`s.
//
// Nothing here assumes a worker, a task or a worktree: the vendor lead (agent/vendorLead.ts) opens a session the same
// way (cwd, MCP servers, permission mode, `readOnly`). `RuntimeAdapter` below is the worker side: it turns a runtime
// into a `WorkerRunAdapter` for the manager, and applies the task's permission mode to each request.

import { isDevToolCommand } from "./claude.ts";
import { join } from "node:path";
import type {
  ApprovalScope, PermissionMode, PlanLimit, WorkerCapabilities, WorkerEvent, WorkerProvider,
} from "../contract/index.ts";
import type { WorkerStartSpec } from "../core/index.ts";
import { Channel } from "./channel.ts";
import { commonGitDir } from "./claude.ts";
import type { AdapterDeps, Blocked, RunOutcome, RuntimeAnswer, WorkerRunAdapter } from "./types.ts";
import { AUTH_TEXT, LIMIT_TEXT, RawLog, firstLine } from "./util.ts";

/** A stdio MCP server handed to a session. */
export interface McpServer {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface SessionSpec {
  cwd: string;
  /** Added to the allowlisted environment; the config folder variable (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, …) rides here. */
  env: Record<string, string>;
  permission: PermissionMode;
  model?: string;
  effort?: string;
  /** Context limit in tokens, where the CLI takes one. */
  contextLimit?: number;
  mcpServers?: McpServer[];
  /** Folders outside `cwd` the session may write (a linked worktree's git dir). */
  writableRoots?: string[];
  /** The vendor session to continue. */
  resume?: string;
  /** No edits at all (the lead): edit tools off where the vendor allows it, a read-only sandbox where it has one. */
  readOnly?: boolean;
  /** Every line the vendor sends or receives, for the raw log. */
  raw?: (line: string) => void;
}

/** A vendor's permission request or question, in the runtime's terms. */
export interface RuntimeRequest {
  id: string;
  kind: "command" | "edit" | "permission" | "tool" | "question";
  /** The command, the files, or the tool and its input, on one line. */
  title: string;
  reason?: string;
  /** What this vendor can grant. `once` is always first. */
  scopes: ApprovalScope[];
  questions?: { id: string; question: string; options?: string[] }[];
}

/** An answer to a request. `answer` is for questions (by question id). */
export type SessionAnswer = RuntimeAnswer | { decision: "answer"; answers: Record<string, string> };

/** What one turn came to (the manager's `RunOutcome` without `stopped`). */
export type TurnOutcome = Omit<RunOutcome, "stopped" | "interrupted">;

export type RuntimeEvent =
  | { kind: "event"; event: WorkerEvent }
  /** The vendor's own session id (thread id), once known. */
  | { kind: "session"; id: string }
  | { kind: "request"; request: RuntimeRequest }
  /** Plan windows the vendor reported in the stream. */
  | { kind: "limits"; limits: PlanLimit[] }
  /** The turn ended. Comes once per `startTurn`, after every event of the turn. */
  | { kind: "turn_end"; outcome: TurnOutcome }
  /** The vendor process is gone. A turn still running ends with it. */
  | { kind: "closed"; error?: string };

export type RuntimeSink = (e: RuntimeEvent) => void;

export interface TurnOptions {
  model?: string;
  effort?: string;
}

export interface RuntimeSession {
  /** Runs one user message as a turn. Resolves once the vendor took it; events follow on the sink, then `turn_end`. */
  startTurn(text: string, opts?: TurnOptions): Promise<void>;
  /** A message into the running turn. */
  steer(text: string): Promise<void>;
  /** Ends the running turn. Its `turn_end` still comes. */
  interrupt(): Promise<void>;
  respond(request: string, answer: SessionAnswer): Promise<void>;
  /** Ends the session and its process. */
  close(): Promise<void>;
  sessionId(): string | undefined;
  /** False once the vendor process has ended: the next turn needs a new session (resumed by id). */
  alive(): boolean;
}

export interface AgentRuntime {
  readonly provider: WorkerProvider;
  capabilities(): WorkerCapabilities;
  open(spec: SessionSpec, sink: RuntimeSink): RuntimeSession;
  /** Plan windows read outside a session. */
  readLimits(): Promise<PlanLimit[]>;
}

/** Login, limit or other failure from an error text. */
export function failureCode(message: string): "auth" | "rate_limit" | "error" {
  return AUTH_TEXT.test(message) ? "auth" : LIMIT_TEXT.test(message) ? "rate_limit" : "error";
}

/** The two events of a failed turn. */
export function failureEvents(provider: WorkerProvider, message: string): WorkerEvent[] {
  const code = failureCode(message);
  return [
    { type: "provider_error", provider, code, branch_saved: true },
    { type: "error", code, message: firstLine(message, 300) },
  ];
}

/** Text the worker gets when it asks a question mid-run: workers decide alone, the lead talks to the user. */
export const QUESTION_DENIED =
  "No one answers questions during a worker run. Make the most reasonable choice yourself, and say what you assumed in your final summary.";

/** Text the worker gets when auto mode refuses a request without asking the user. */
export const AUTO_DENIED = "Not allowed in auto mode. Find another way inside the worktree, or stop and say what you could not do.";

// ---- The worker side ----

interface Run {
  channel: Channel<WorkerEvent>;
  raw: RawLog;
  done: Promise<RunOutcome>;
  resolve: (o: RunOutcome) => void;
  settled: boolean;
}

interface TaskState {
  spec: WorkerStartSpec;
  session?: RuntimeSession;
  /** Vendor session id: survives the process, so the next turn can resume it. */
  vendorSession?: string;
  runs: number;
  run?: Run;
  stopped: boolean;
  interrupted: boolean;
  /** Requests the auto policy refused this turn: they come back as `approval_needed` at the end. */
  denied: Blocked[];
}

/**
 * A `WorkerRunAdapter` over any runtime: one vendor session per task, one turn per `start`/`send`. The task's
 * permission mode decides who answers a request:
 *
 * | Mode | Edits | Commands, tools | Questions |
 * |---|---|---|---|
 * | `approval-required` | the user | the user | refused |
 * | `auto-edits` | allowed | the user | refused |
 * | `auto` (default) | the vendor's own auto mode; anything it still asks is refused and reported as `approval_needed` at the end | same | refused |
 * | `full` | allowed | allowed | refused |
 *
 * "The user" means an `approval_request` event: the manager turns it into the task's `request` and the inbox card.
 */
export class RuntimeAdapter implements WorkerRunAdapter {
  readonly provider: WorkerProvider;
  private readonly tasks = new Map<number, TaskState>();
  private streamLimits: PlanLimit[] = [];

  constructor(readonly runtime: AgentRuntime, protected readonly deps: Pick<AdapterDeps, "rawDir" | "secrets">) {
    this.provider = runtime.provider;
  }

  capabilities(): WorkerCapabilities {
    return this.runtime.capabilities();
  }

  async start(spec: WorkerStartSpec): Promise<void> {
    const st: TaskState = { spec, runs: 0, stopped: false, interrupted: false, denied: [] };
    this.tasks.set(spec.task, st);
    await this.turn(st, spec.brief);
  }

  restore(spec: WorkerStartSpec, session: string): void {
    this.tasks.set(spec.task, { spec, vendorSession: session, runs: 1000 + (Date.now() % 100_000), stopped: false, interrupted: false, denied: [] });
  }

  setModel(task: number, model: string | undefined): void {
    const st = this.tasks.get(task);
    if (!st) return;
    const { model: _old, ...rest } = st.spec;
    st.spec = model ? { ...rest, model } : rest;
  }

  setPermission(task: number, mode: PermissionMode): void {
    const st = this.tasks.get(task);
    if (!st || st.spec.permission === mode) return;
    st.spec = { ...st.spec, permission: mode };
    // The mode is a session setting for most vendors: the next turn opens the session again (resumed by id).
    if (!st.run || st.run.settled) {
      void st.session?.close();
      st.session = undefined;
    }
  }

  async send(task: number, message: string): Promise<void> {
    const st = this.need(task);
    await this.turn(st, message);
  }

  async stop(task: number): Promise<void> {
    const st = this.tasks.get(task);
    if (!st) return;
    st.stopped = true;
    const s = st.session;
    st.session = undefined;
    await s?.close().catch(() => undefined);
    this.settle(st, { finished: false, summary: "", blocked: [], failed: false });
  }

  async interrupt(task: number): Promise<void> {
    const st = this.need(task);
    if (!st.run || st.run.settled || !st.session) throw new Error(`task ${task} has no running turn`);
    st.interrupted = true;
    await st.session.interrupt();
  }

  async steer(task: number, text: string): Promise<void> {
    const st = this.need(task);
    if (!st.run || st.run.settled || !st.session) throw new Error(`task ${task} has no running turn`);
    st.run.raw.line(`# steer: ${JSON.stringify(text)}`);
    await st.session.steer(text);
  }

  async respond(task: number, request: string, answer: RuntimeAnswer): Promise<void> {
    const st = this.need(task);
    if (!st.session) throw new Error(`task ${task} has no live session`);
    await st.session.respond(request, answer);
  }

  events(task: number): AsyncIterable<WorkerEvent> {
    const r = this.need(task).run;
    if (!r) throw new Error(`task ${task} has no run`);
    return r.channel;
  }

  result(task: number): Promise<RunOutcome> {
    const r = this.need(task).run;
    if (!r) throw new Error(`task ${task} has no run`);
    return r.done;
  }

  rawLog(task: number): string | undefined {
    return this.tasks.get(task)?.run?.raw.path;
  }

  sessionId(task: number): string | undefined {
    const st = this.tasks.get(task);
    return st?.session?.sessionId() ?? st?.vendorSession;
  }

  async readLimits(): Promise<PlanLimit[]> {
    const read = await this.runtime.readLimits().catch(() => []);
    return read.length > 0 ? read : this.streamLimits;
  }

  // ---- internals ----

  private need(task: number): TaskState {
    const st = this.tasks.get(task);
    if (!st) throw new Error(`unknown worker task ${task}`);
    return st;
  }

  private async turn(st: TaskState, text: string): Promise<void> {
    st.runs += 1;
    st.stopped = false;
    st.interrupted = false;
    st.denied = [];
    const raw = new RawLog(join(this.deps.rawDir, `task-${st.spec.task}-${this.provider}-run${st.runs}.ndjson`), this.deps.secrets);
    let resolve!: (o: RunOutcome) => void;
    const done = new Promise<RunOutcome>((r) => (resolve = r));
    const run: Run = { channel: new Channel<WorkerEvent>(), raw, done, resolve, settled: false };
    st.run = run;
    try {
      if (!st.session || !st.session.alive()) st.session = this.open(st);
      await st.session.startTurn(text, { ...(st.spec.model ? { model: st.spec.model } : {}), ...(st.spec.effort ? { effort: st.spec.effort } : {}) });
    } catch (e) {
      if (run.settled) return;
      const message = e instanceof Error ? e.message : String(e);
      for (const ev of failureEvents(this.provider, message)) run.channel.push(ev);
      this.settle(st, { finished: false, summary: "", blocked: [], failed: true, failure: failureCode(message) });
    }
  }

  private open(st: TaskState): RuntimeSession {
    const spec = st.spec;
    const git = commonGitDir(spec.cwd);
    const writableRoots = git && git !== join(spec.cwd, ".git") ? [git] : [];
    const session = this.runtime.open(
      {
        cwd: spec.cwd, env: spec.env, permission: spec.permission ?? "auto",
        ...(spec.model ? { model: spec.model } : {}), ...(spec.effort ? { effort: spec.effort } : {}),
        ...(spec.contextLimit ? { contextLimit: spec.contextLimit } : {}),
        ...(writableRoots.length ? { writableRoots } : {}),
        ...(st.vendorSession ? { resume: st.vendorSession } : {}),
        raw: (line) => st.run?.raw.line(line),
      },
      (e) => this.onEvent(st, session, e),
    );
    return session;
  }

  private onEvent(st: TaskState, session: RuntimeSession, e: RuntimeEvent): void {
    // A closed session's late events (after `stop`) go nowhere.
    if (st.session !== session && e.kind !== "session") return;
    const run = st.run;
    switch (e.kind) {
      case "session":
        st.vendorSession = e.id;
        return;
      case "event":
        if (run && !run.settled) run.channel.push(e.event);
        return;
      case "limits":
        if (e.limits.length > 0) this.streamLimits = e.limits;
        return;
      case "request":
        this.policy(st, session, e.request);
        return;
      case "turn_end":
        this.endTurn(st, e.outcome);
        return;
      case "closed":
        if (run && !run.settled && !st.stopped && !st.interrupted) {
          const message = e.error || `${this.provider} exited during the turn`;
          for (const ev of failureEvents(this.provider, message)) run.channel.push(ev);
          this.settle(st, { finished: false, summary: "", blocked: [], failed: true, failure: failureCode(message) });
        } else if (run && !run.settled) {
          this.settle(st, { finished: false, summary: "", blocked: [], failed: false });
        }
        return;
    }
  }

  /** Who answers a request: the permission mode, or the user through an `approval_request` event. */
  private policy(st: TaskState, session: RuntimeSession, r: RuntimeRequest): void {
    const mode = st.spec.permission ?? "auto";
    const push = (ev: WorkerEvent) => st.run && !st.run.settled && st.run.channel.push(ev);
    const auto = (answer: SessionAnswer) => void session.respond(r.id, answer).catch(() => undefined);
    if (r.kind === "question") return auto({ decision: "deny", note: QUESTION_DENIED });
    if (mode === "full" || (mode === "auto-edits" && r.kind === "edit")) {
      push({ type: "approval_answer", request: r.id, decision: "approve", scope: "once", source: "policy" });
      return auto({ decision: "approve", scope: "once" });
    }
    // The simulator, Xcode and gh reach system services a sandbox blocks: auto mode lets them out, as Claude Code's
    // `excludedCommands` does (daemon/workers.md, "Dev tools").
    if (mode === "auto" && r.kind === "command" && isDevToolCommand(r.title)) {
      push({ type: "approval_answer", request: r.id, decision: "approve", scope: "once", source: "policy" });
      return auto({ decision: "approve", scope: "once" });
    }
    if (mode === "auto") {
      st.denied.push({ command: r.title, reason: r.reason ? `needs permission: ${r.reason}` : "needs permission", call: r.id });
      return auto({ decision: "deny", note: AUTO_DENIED });
    }
    push({
      type: "approval_request", request: r.id, kind: r.kind, title: r.title,
      ...(r.reason ? { reason: r.reason } : {}), scopes: r.scopes.length ? r.scopes : ["once"],
    });
  }

  private endTurn(st: TaskState, o: TurnOutcome): void {
    const run = st.run;
    if (!run || run.settled) return;
    let blocked = o.blocked;
    // Auto mode refused something and the worker gave up: the same card as a sandbox refusal.
    if (!o.failed && blocked.length === 0 && st.denied.length > 0 && !st.interrupted) {
      const last = st.denied.at(-1) as Blocked;
      const tried = st.denied.map((d) => d.command).filter((c) => c !== last.command);
      blocked = [{ ...last, ...(tried.length ? { tried } : {}) }];
      run.channel.push({ type: "approval_needed", call: last.call ?? "blocked", command: last.command, reason: last.reason, ...(tried.length ? { tried } : {}) });
    }
    this.settle(st, { ...o, blocked });
  }

  private settle(st: TaskState, o: TurnOutcome): void {
    const run = st.run;
    if (!run || run.settled) return;
    run.settled = true;
    run.channel.close();
    const stopped = st.stopped || st.interrupted;
    // An interrupted turn reports no failure: the vendor's "cancelled" is what the user asked for.
    const outcome: RunOutcome = stopped ? { ...o, failed: false, stopped, ...(st.interrupted ? { interrupted: true } : {}) } : { ...o, stopped };
    if (stopped) delete outcome.failure;
    run.resolve(outcome);
  }
}

/** Picks one of several adapters per task when it starts (a setting or a version check decides), then sticks to it. */
export class ChoiceAdapter implements WorkerRunAdapter {
  private readonly chosen = new Map<number, WorkerRunAdapter>();

  constructor(readonly provider: WorkerProvider, private readonly pick: () => WorkerRunAdapter) {}

  private of(task: number): WorkerRunAdapter {
    const a = this.chosen.get(task);
    if (!a) throw new Error(`unknown worker task ${task}`);
    return a;
  }

  capabilities(): WorkerCapabilities {
    return this.pick().capabilities();
  }

  /** The adapter a task runs on (tests). */
  adapterOf(task: number): WorkerRunAdapter | undefined {
    return this.chosen.get(task);
  }

  async start(spec: WorkerStartSpec): Promise<void> {
    const a = this.pick();
    this.chosen.set(spec.task, a);
    await a.start(spec);
  }

  restore(spec: WorkerStartSpec, session: string): void {
    const a = this.pick();
    this.chosen.set(spec.task, a);
    a.restore?.(spec, session);
  }

  setModel(task: number, model: string | undefined): void {
    this.chosen.get(task)?.setModel?.(task, model);
  }

  setPermission(task: number, mode: PermissionMode): void {
    this.chosen.get(task)?.setPermission?.(task, mode);
  }

  send(task: number, message: string): Promise<void> {
    return this.of(task).send(task, message);
  }

  async stop(task: number): Promise<void> {
    await this.chosen.get(task)?.stop(task);
  }

  events(task: number): AsyncIterable<WorkerEvent> {
    return this.of(task).events(task);
  }

  result(task: number): Promise<RunOutcome> {
    return this.of(task).result(task);
  }

  rawLog(task: number): string | undefined {
    return this.chosen.get(task)?.rawLog(task);
  }

  sessionId(task: number): string | undefined {
    return this.chosen.get(task)?.sessionId(task);
  }

  readLimits(): Promise<PlanLimit[]> {
    return this.pick().readLimits();
  }

  async steer(task: number, text: string): Promise<void> {
    const a = this.of(task);
    if (!a.steer) throw new Error(`${this.provider} cannot take a message mid-turn`);
    await a.steer(task, text);
  }

  async interrupt(task: number): Promise<void> {
    const a = this.of(task);
    if (!a.interrupt) throw new Error(`${this.provider} cannot interrupt a turn`);
    await a.interrupt(task);
  }

  async respond(task: number, request: string, answer: RuntimeAnswer): Promise<void> {
    const a = this.of(task);
    if (!a.respond) throw new Error(`${this.provider} has no live approvals`);
    await a.respond(task, request, answer);
  }
}
