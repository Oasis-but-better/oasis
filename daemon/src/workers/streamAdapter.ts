// Base for the vendors that stream JSON lines on stdout (Claude Code, Codex). One process per run:
// `start` runs the brief, `send` runs again with the vendor's resume flag. Antigravity talks ACP
// instead and has its own class.

import { join } from "node:path";
import type { PlanLimit, WorkerCapabilities, WorkerEvent, WorkerProvider } from "../contract/index.ts";
import type { WorkerStartSpec } from "../core/index.ts";
import { Channel } from "./channel.ts";
import type { Proc } from "./process.ts";
import type { AdapterDeps, LineMapper, RunOutcome, WorkerRunAdapter } from "./types.ts";
import { AUTH_TEXT, LIMIT_TEXT, RawLog, firstLine } from "./util.ts";

interface Run {
  channel: Channel<WorkerEvent>;
  mapper: LineMapper;
  raw: RawLog;
  proc: Proc;
  done: Promise<RunOutcome>;
}

interface TaskState {
  spec: WorkerStartSpec;
  runs: number;
  session?: string;
  stopped: boolean;
  run?: Run;
}

export interface LaunchInput {
  spec: WorkerStartSpec;
  prompt: string;
  /** The vendor session to continue. */
  resume?: string;
  task: number;
}

export abstract class StreamAdapter implements WorkerRunAdapter {
  abstract readonly provider: WorkerProvider;
  protected abstract defaultBin: string;
  protected abstract buildArgs(i: LaunchInput): string[];
  protected abstract createMapper(): LineMapper;
  abstract readLimits(): Promise<PlanLimit[]>;
  abstract capabilities(): WorkerCapabilities;

  private readonly tasks = new Map<number, TaskState>();
  /** Latest plan windows any run reported. */
  protected lastLimits: PlanLimit[] = [];

  constructor(protected readonly deps: AdapterDeps) {}

  async start(spec: WorkerStartSpec): Promise<void> {
    const st: TaskState = { spec, runs: 0, stopped: false };
    this.tasks.set(spec.task, st);
    this.launch(st, spec.brief);
  }

  restore(spec: WorkerStartSpec, session: string): void {
    // `runs` starts high so the raw log of the next run does not overwrite an earlier one.
    this.tasks.set(spec.task, { spec, runs: 1000 + Date.now() % 100_000, session, stopped: false });
  }

  setModel(task: number, model: string | undefined): void {
    const st = this.tasks.get(task);
    if (!st) return;
    const { model: _old, ...rest } = st.spec;
    st.spec = model ? { ...rest, model } : rest;
  }

  async send(task: number, message: string): Promise<void> {
    const st = this.need(task);
    st.stopped = false;
    this.launch(st, message, st.session);
  }

  async stop(task: number): Promise<void> {
    const st = this.tasks.get(task);
    if (!st) return;
    st.stopped = true;
    st.run?.proc.kill();
  }

  events(task: number): AsyncIterable<WorkerEvent> {
    const run = this.need(task).run;
    if (!run) throw new Error(`task ${task} has no run`);
    return run.channel;
  }

  result(task: number): Promise<RunOutcome> {
    const run = this.need(task).run;
    if (!run) throw new Error(`task ${task} has no run`);
    return run.done;
  }

  rawLog(task: number): string | undefined {
    return this.tasks.get(task)?.run?.raw.path;
  }

  sessionId(task: number): string | undefined {
    return this.tasks.get(task)?.session;
  }

  private need(task: number): TaskState {
    const st = this.tasks.get(task);
    if (!st) throw new Error(`unknown worker task ${task}`);
    return st;
  }

  private launch(st: TaskState, prompt: string, resume?: string): void {
    st.runs += 1;
    const task = st.spec.task;
    const bin = this.deps.bin ?? this.defaultBin;
    const args = [...(this.deps.prefixArgs ?? []), ...this.buildArgs({ spec: st.spec, prompt, resume, task })];
    const raw = new RawLog(join(this.deps.rawDir, `task-${task}-${this.provider}-run${st.runs}.ndjson`), this.deps.secrets);
    const mapper = this.createMapper();
    const channel = new Channel<WorkerEvent>();
    const proc = this.deps.run({ cmd: bin, args, cwd: st.spec.cwd, env: st.spec.env, stdin: "ignore" });
    const run: Run = { channel, mapper, raw, proc, done: Promise.resolve(undefined as never) };
    st.run = run;
    run.done = this.pump(st, run);
  }

  private async pump(st: TaskState, run: Run): Promise<RunOutcome> {
    const { mapper, channel, proc, raw } = run;
    try {
      for await (const line of proc.lines) {
        raw.line(line);
        for (const ev of mapper.map(line)) channel.push(ev);
        const sid = mapper.sessionId();
        if (sid) st.session = sid;
      }
      const exit = await proc.exited;
      const err = proc.stderr().trim();
      if (err) raw.line(`# stderr: ${err}`);
      for (const ev of mapper.end()) channel.push(ev);
      const o = mapper.outcome();
      let { failed, failure } = o;
      // A process that ends nonzero with no end marker and no error of its own: say so.
      if (!st.stopped && !o.finished && !failed) {
        failed = true;
        const code = AUTH_TEXT.test(err) ? "auth" : LIMIT_TEXT.test(err) ? "rate_limit" : "exit";
        failure = code;
        channel.push({
          type: "provider_error",
          provider: this.provider,
          code,
          branch_saved: true,
        });
        channel.push({
          type: "error",
          code,
          message: firstLine(err || `${this.provider} exited ${exit.code ?? exit.signal} with no result`, 300),
        });
      }
      const lim = mapper.limits();
      if (lim.length > 0) this.lastLimits = lim;
      return { ...o, failed, failure, stopped: st.stopped };
    } finally {
      channel.close();
    }
  }
}
