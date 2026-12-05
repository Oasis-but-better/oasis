// Runs agents. One run = one process = one turn; a vendor session spans many runs.
// Lifecycle (spec section 6): token and config, spawn, stream, wait for reply or ask, synthesis, resume retry, notes.

import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import type { Attachment, InboxAgent, Message, Workspace } from "../contract/index.ts";
import type { Bus, Clock } from "../core/interfaces.ts";
import { InboxStore, type RunRow, type ThreadRow } from "../inbox/store.ts";
import { hashToken, issueToken } from "../server/pairing.ts";
import type { Store } from "../store/index.ts";
import type { Adapter, AgentEvent, Turn } from "./adapter.ts";
import { rulesText, transcriptText } from "./brief.ts";
import { claudeMcpConfig } from "./claude.ts";
import { spawnAgent, type AgentProcess, type Spawner } from "./spawn.ts";

export interface RunnerOptions {
  /** Most runs at once on this Mac (`OASIS_MAX_RUNS`). Default 4. */
  maxRuns?: number;
  /** Hard cap per run (`OASIS_RUN_MAX_MS`). Default 4 hours. */
  maxMs?: number;
  /** Wait for the process to exit after `reply`. Default 120 s. */
  replyGraceMs?: number;
  /** Wait for the process to exit after `ask`. Default 30 s. */
  askGraceMs?: number;
  /** Between SIGTERM and SIGKILL. Default 10 s. */
  killMs?: number;
}

export interface RunnerDeps {
  store: Store;
  inbox: InboxStore;
  bus: Bus;
  clock: Clock;
  adapters: Record<InboxAgent, Adapter>;
  /** The program for an agent, or undefined when it is not installed. */
  resolveBin(agent: InboxAgent): Promise<string | undefined>;
  /** `ws://127.0.0.1:<port>` of this daemon's loopback listener. */
  url(): string;
  /** How an agent starts `oasis mcp-mail`: `process.execPath <main.js> mcp-mail`, never from PATH. */
  mcpCommand: { command: string; args: string[] };
  /** Closes the agent connections of a revoked token. */
  dropToken?(hash: string): void;
  spawner?: Spawner;
  log?: (line: string) => void;
  userHome?: string;
  options?: RunnerOptions;
}

interface Live {
  run: RunRow;
  thread: string;
  adapter: Adapter;
  proc?: AgentProcess;
  stopReason?: "user" | "cap" | "shutdown";
  timers: Set<ReturnType<typeof setTimeout>>;
  done: Promise<void>;
}

interface Kick {
  /** Do not resume the vendor session: start fresh with the thread as the brief. */
  fresh?: boolean;
  /** This turn is the one fresh retry after a failed resume. */
  retried?: boolean;
  /** Owner messages after this seq are the prompt (a retry keeps the first try's). */
  from?: number;
}

const HOUR = 3_600_000;

/** True when `pid` is alive and started within a few seconds of `at`: the process a run spawned, not a reused pid. */
function startedNear(pid: number, at: Date): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  let etime: string;
  try {
    etime = execFileSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000 }).trim();
  } catch {
    return false;
  }
  // `[[dd-]hh:]mm:ss`
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!m) return false;
  const secs = ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
  return Math.abs(Date.now() - secs * 1000 - at.getTime()) <= 5_000;
}
const STOPPED_NOTE = "The Mac daemon stopped while this was running. Reply to continue the session.";

export class Runner {
  private readonly live = new Map<string, Live>();
  private readonly queue: { run: RunRow; kick: Kick }[] = [];
  private readonly pending = new Map<string, Kick>();
  /** Per thread: the last owner message a run already got as its prompt. */
  private readonly delivered = new Map<string, number>();
  private shuttingDown = false;
  private readonly opt: Required<RunnerOptions>;
  private readonly spawner: Spawner;

  constructor(private readonly d: RunnerDeps) {
    this.opt = {
      maxRuns: d.options?.maxRuns ?? (Number(process.env.OASIS_MAX_RUNS) || 4),
      maxMs: d.options?.maxMs ?? (Number(process.env.OASIS_RUN_MAX_MS) || 4 * HOUR),
      replyGraceMs: d.options?.replyGraceMs ?? 120_000,
      askGraceMs: d.options?.askGraceMs ?? 30_000,
      killMs: d.options?.killMs ?? 10_000,
    };
    this.spawner = d.spawner ?? spawnAgent;
  }

  private log(line: string): void {
    this.d.log?.(`${this.d.clock.now().toISOString()} agents: ${line}`);
  }

  // ---- Entry points ----

  /** The thread has a new owner message to answer. Starts a run, queues it, or waits for the active run to end. */
  kick(thread: string, kick: Kick = {}): void {
    if (this.shuttingDown) return;
    const t = this.d.inbox.thread(thread);
    if (!t) return;
    if (this.isBusy(thread)) {
      this.pending.set(thread, { ...this.pending.get(thread), ...kick });
      return;
    }
    const run = this.d.inbox.createRun(thread, t.agent, "queued");
    this.d.inbox.setStatus(thread, "queued");
    this.d.inbox.publish(undefined, thread);
    this.queue.push({ run, kick });
    this.schedule();
  }

  /** Stops the thread's run (SIGTERM, then SIGKILL) and forgets anything waiting. */
  stop(thread: string): void {
    this.pending.delete(thread);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i]!;
      if (q.run.thread !== thread) continue;
      this.queue.splice(i, 1);
      this.d.store.transaction(() => {
        this.d.inbox.endRun(q.run.id, "stopped", null);
        this.d.inbox.setStatus(thread, "stopped");
        this.d.inbox.publish(undefined, thread);
      });
    }
    const l = this.live.get(thread);
    if (!l) return;
    l.stopReason = "user";
    this.terminate(l);
  }

  /** An agent command arrived for this run: wait for the process to exit, then end it. */
  noteTool(runId: string, kind: "reply" | "ask"): void {
    const l = [...this.live.values()].find((x) => x.run.id === runId);
    if (!l) return;
    const grace = kind === "reply" ? this.opt.replyGraceMs : this.opt.askGraceMs;
    this.timer(l, grace, () => this.terminate(l));
  }

  isBusy(thread: string): boolean {
    return this.live.has(thread) || this.queue.some((q) => q.run.thread === thread);
  }

  get activeCount(): number {
    return this.live.size;
  }

  /** Resolves when nothing runs and nothing waits. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.live.size > 0 || this.queue.length > 0) {
      await Promise.all([...this.live.values()].map((l) => l.done));
      await new Promise((r) => setImmediate(r));
    }
  }

  /**
   * At daemon start: runs left `running` or `queued` by a dead process become `interrupted`, with a note on their thread.
   * An agent still alive from such a run is killed with its process group, and its config file is removed.
   */
  recover(): void {
    for (const r of this.d.inbox.runningRuns()) {
      if (r.pid && r.started_at && startedNear(r.pid, new Date(r.started_at))) {
        try { process.kill(-r.pid, "SIGKILL"); } catch { /* gone */ }
        this.log(`run ${r.id}: killed its orphaned agent (pid ${r.pid})`);
      }
      rmSync(join(this.d.store.dataDir, "runs", r.id, "mcp.json"), { force: true });
      this.d.store.transaction(() => {
        if (r.token_hash) this.d.store.revokeToken(r.token_hash);
        this.d.inbox.endRun(r.id, "interrupted", null);
        const note = this.d.inbox.addMessage({
          thread: r.thread, sender: "system", kind: "note", run: r.id,
          body: "The Mac daemon restarted while this was running. Reply to continue the session.",
        });
        this.d.inbox.setStatus(r.thread, "failed");
        this.d.inbox.publish(undefined, r.thread, [note]);
      });
      this.log(`run ${r.id} interrupted by a restart`);
    }
  }

  /** At shutdown: children get SIGTERM, then SIGKILL after the kill delay. Returns when they are gone. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.pending.clear();
    for (const q of this.queue.splice(0)) {
      this.d.store.transaction(() => {
        this.d.inbox.endRun(q.run.id, "interrupted", null);
        const note = this.d.inbox.addMessage({ thread: q.run.thread, sender: "system", kind: "note", body: STOPPED_NOTE, run: q.run.id });
        this.d.inbox.setStatus(q.run.thread, "failed");
        this.d.inbox.publish(undefined, q.run.thread, [note]);
      });
    }
    for (const l of this.live.values()) {
      l.stopReason = "shutdown";
      this.terminate(l);
    }
    await Promise.all([...this.live.values()].map((l) => l.done));
  }

  // ---- Scheduling ----

  private schedule(): void {
    while (!this.shuttingDown && this.live.size < this.opt.maxRuns) {
      const i = this.queue.findIndex((q) => !this.live.has(q.run.thread));
      if (i < 0) return;
      const [next] = this.queue.splice(i, 1);
      this.begin(next!.run, next!.kick);
    }
  }

  private timer(l: Live, ms: number, fn: () => void): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      l.timers.delete(t);
      fn();
    }, ms);
    t.unref();
    l.timers.add(t);
    return t;
  }

  private terminate(l: Live): void {
    if (!l.proc) return;
    l.proc.kill("SIGTERM");
    this.timer(l, this.opt.killMs, () => l.proc?.kill("SIGKILL"));
  }

  private begin(run: RunRow, kick: Kick): void {
    const l: Live = { run, thread: run.thread, adapter: this.d.adapters[run.agent], timers: new Set(), done: Promise.resolve() };
    this.live.set(run.thread, l);
    l.done = this.execute(l, kick)
      .catch((e: unknown) => this.log(`run ${run.id} crashed: ${(e as Error).message}`))
      .finally(() => {
        for (const t of l.timers) clearTimeout(t);
        this.live.delete(run.thread);
        const next = this.pending.get(run.thread);
        const t = this.d.inbox.thread(run.thread);
        this.pending.delete(run.thread);
        if (next && t && !t.done_at && !this.shuttingDown) this.kick(run.thread, next);
        this.schedule();
      });
  }

  // ---- One run ----

  /** The owner messages not yet given to any run (after the last delivered one, else after the last agent message). */
  private promptFor(t: ThreadRow, fresh: boolean, from?: number): { prompt: string; upTo: number; from: number; attachments: Attachment[] } {
    const msgs = this.d.inbox.messages(t.id);
    const lastAgentSeq = msgs.reduce((n, m) => (m.sender === "agent" ? m.seq : n), 0);
    const start = from ?? this.delivered.get(t.id) ?? lastAgentSeq;
    const owner = msgs.filter((m) => m.sender === "owner" && m.seq > start);
    const upTo = owner.reduce((n, m) => Math.max(n, m.seq), start);
    const attachments = owner.flatMap((m) => m.attachments);
    const text = owner.map((m) => m.body.trim()).filter(Boolean).join("\n\n");
    if (!fresh) return { prompt: text, upTo, from: start, attachments };
    const label = this.d.adapters[t.agent].label;
    const before = owner[0] ? msgs.slice(0, msgs.indexOf(owner[0])) : msgs;
    const source = t.forwarded_from && before.every((m) => m.sender !== "agent") ? this.d.inbox.messages(t.forwarded_from) : [];
    const history = transcriptText([...source, ...before], label);
    return { prompt: history ? `Earlier in this thread:\n\n${history}\n\n---\nNew message from the owner:\n\n${text}` : text, upTo, from: start, attachments };
  }

  /** Truncates `name` to fit `maxBytes` (255) in UTF-8 after adding `prefix`, preserving the extension. */
  private capFileName(prefix: string, name: string, maxBytes = 255): string {
    const budget = maxBytes - Buffer.byteLength(prefix, "utf8");
    const ext = extname(name);
    const keepExt = Buffer.byteLength(ext, "utf8") < budget ? ext : "";
    const stemBudget = Math.max(1, budget - Buffer.byteLength(keepExt, "utf8"));
    let stem = keepExt ? name.slice(0, name.length - keepExt.length) : name;
    while (Buffer.byteLength(stem, "utf8") > stemBudget && stem.length > 0) {
      stem = stem.slice(0, -1);
    }
    return `${prefix}${stem || "file"}${keepExt}`;
  }

  /** Copies owner attachments into `<runDir>/attachments` so the agent can read them. */
  private materializeAttachments(runDir: string, list: Attachment[]): { dir?: string; note: string } {
    if (list.length === 0) return { note: "" };
    const dir = join(runDir, "attachments");
    const lines: string[] = [];
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      const src = join(this.d.store.dataDir, "inbox-blobs", a.sha256.slice(0, 2), a.sha256);
      if (!existsSync(src)) continue;
      const raw = basename(a.name).replace(/[/\\\0]/g, "_").trim();
      const safe = !raw || raw === "." || raw === ".." ? "file" : raw;
      const dest = join(dir, this.capFileName(`${i + 1}-`, safe));
      try {
        if (lines.length === 0) mkdirSync(dir, { recursive: true, mode: 0o700 });
        copyFileSync(src, dest);
        chmodSync(dest, 0o400);
      } catch {
        throw new Error(`could not prepare attachment "${safe}"`);
      }
      lines.push(`- ${dest} (${a.mime}, ${a.bytes} bytes)`);
    }
    if (lines.length === 0) return { note: "" };
    return { dir, note: `\n\nAttached files:\n${lines.join("\n")}` };
  }

  private async execute(l: Live, kick: Kick): Promise<void> {
    const { inbox, store } = this.d;
    const run = l.run;
    const t = inbox.thread(run.thread);
    if (!t) return;
    const ws = store.get<Workspace>("workspaces", t.workspace);
    const label = l.adapter.label;
    const fail = (why: string) => this.finish(l, { outcome: "failed", status: "failed", note: why, exitCode: null });

    if (!ws) return fail(`${label} could not start: the workspace no longer exists.`);
    const bin = await this.d.resolveBin(t.agent);
    // Stopped or shut down while waiting: end without a token or a process.
    if (l.stopReason) return this.finishStopped(l, { exitCode: null });
    if (!bin) return fail(`${label} could not start: its command line tool is not installed on this Mac.`);

    const fresh = kick.fresh === true || !t.session;
    if (fresh && t.session) inbox.setSession(t.id, null);
    const runDir = join(store.dataDir, "runs", run.id);
    const outDir = join(runDir, "out");
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const built = this.promptFor(t, fresh, kick.from);
    // Advance delivered even if materializing attachments fails, so a bad attachment never poisons later replies.
    this.delivered.set(t.id, built.upTo);
    let mat: { dir?: string; note: string };
    try {
      mat = this.materializeAttachments(runDir, built.attachments);
    } catch (e: unknown) {
      return fail(`${label} could not start: ${(e as Error).message}.`);
    }
    const token = issueToken(store, `agent:${run.id}`);
    const tokenHash = hashToken(token);
    // Stored at once, not only at spawn: a crash during setup leaves a token that `recover` can revoke.
    store.db.prepare("UPDATE runs SET token_hash = ? WHERE id = ?").run(tokenHash, run.id);
    const mcpConfigPath = join(runDir, "mcp.json");
    const logPath = join(runDir, "stream.ndjson");
    const mcp = {
      command: this.d.mcpCommand.command,
      args: this.d.mcpCommand.args,
      env: { OASIS_URL: this.d.url(), OASIS_TOKEN: token, OASIS_RUN: run.id, OASIS_OUT_DIR: outDir },
    };
    writeFileSync(mcpConfigPath, JSON.stringify(claudeMcpConfig(mcp)), { mode: 0o600 });
    chmodSync(mcpConfigPath, 0o600);
    const logFd = openSync(logPath, "a", 0o600);
    chmodSync(logPath, 0o600);

    const prompt = (built.prompt + mat.note).trim();
    const turn: Turn = {
      bin,
      prompt,
      rules: rulesText({ workspaceName: ws.name, folder: ws.folder, preapproved: ws.preapproved }),
      ...(fresh ? {} : { session: t.session! }),
      cwd: ws.folder,
      runId: run.id,
      outDir,
      ...(mat.dir ? { attachmentsDir: mat.dir } : {}),
      mcpConfigPath,
      mcp,
    };

    const home = this.d.userHome ?? process.env.OASIS_USER_HOME ?? homedir();
    const denials = new Set<string>();
    let sessionSeen = false;
    let limit = false;
    let lastActivityAt = -Infinity;
    let pendingActivity: string | undefined;
    let activityTimer: ReturnType<typeof setTimeout> | undefined;
    const cancelActivityTimer = () => {
      if (activityTimer) {
        clearTimeout(activityTimer);
        l.timers.delete(activityTimer);
        activityTimer = undefined;
      }
      pendingActivity = undefined;
    };
    const emitActivity = (text: string) => {
      lastActivityAt = this.d.clock.now().getTime();
      inbox.setActivity(t.id, text);
      inbox.publish(undefined, t.id);
    };
    let result: { text: string; is_error: boolean } | undefined;
    let stderrTail: string[] = [];
    const onEvents = (events: AgentEvent[]) => {
      for (const e of events) {
        if (e.kind === "session_id" && !sessionSeen) {
          sessionSeen = true;
          inbox.setRunSession(run.id, e.id);
          inbox.setSession(t.id, e.id);
        } else if (e.kind === "activity") {
          const elapsed = this.d.clock.now().getTime() - lastActivityAt;
          if (elapsed >= 1000) {
            cancelActivityTimer();
            emitActivity(e.text);
          } else {
            pendingActivity = e.text;
            if (!activityTimer) {
              activityTimer = this.timer(l, 1000 - elapsed, () => {
                activityTimer = undefined;
                const next = pendingActivity;
                pendingActivity = undefined;
                if (next !== undefined && this.live.get(t.id) === l) emitActivity(next);
              });
            }
          }
        } else if (e.kind === "denial") denials.add(e.tool);
        else if (e.kind === "limit") limit = true;
        else if (e.kind === "result") result = { text: e.text, is_error: e.is_error };
      }
    };
    const inv = l.adapter.argv(turn);
    let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
    let setupError: string | undefined;
    try {
      try {
        await l.adapter.prepare?.(turn);
      } catch (e) {
        setupError = (e as Error).message;
      }
      // `stop` or `shutdown` during `prepare` found no process to kill: never spawn after it.
      if (setupError === undefined && !l.stopReason) l.proc = this.spawner(inv, {
        cwd: ws.folder,
        onLine: (line) => {
          try { writeSync(logFd, `${line}\n`); } catch { /* log closed */ }
          onEvents(l.adapter.parse(line, ws.folder, home));
        },
        onStderrLine: (line) => {
          stderrTail = [...stderrTail, line].slice(-5);
          try { writeSync(logFd, `${JSON.stringify({ stderr: line })}\n`); } catch { /* log closed */ }
          onEvents(l.adapter.parseStderr?.(line) ?? []);
        },
      });
      if (l.proc) {
        inbox.startRun(run.id, { pid: l.proc.pid ?? null, tokenHash, logPath });
        inbox.setStatus(t.id, "working");
        inbox.publish(undefined, t.id);
        this.timer(l, this.opt.maxMs, () => {
          l.stopReason = "cap";
          this.terminate(l);
        });
        exit = await l.proc.exited;
      }
    } finally {
      cancelActivityTimer();
      try { closeSync(logFd); } catch { /* already closed */ }
      rmSync(mcpConfigPath, { force: true });
      store.revokeToken(tokenHash);
      this.d.dropToken?.(tokenHash);
    }

    if (setupError !== undefined) return fail(`${label} could not start: ${setupError.slice(0, 300)}`);

    // What the agent said through its tools, by this run.
    const mine = inbox.messages(t.id).filter((m: Message) => m.sender === "agent" && this.runOf(m) === run.id);
    const toolCall = mine.find((m) => m.kind === "reply" || m.kind === "question");
    const noteDenials = denials.size > 0
      ? `${label} was not allowed to use: ${[...denials].join(", ")}. Allow them in the workspace's agent settings to let it continue.`
      : undefined;
    const base = { exitCode: exit.code, denials: noteDenials, denied: [...denials] };

    if (toolCall) return this.finish(l, { ...base, outcome: toolCall.kind === "reply" ? "replied" : "asked", status: toolCall.kind === "reply" ? "replied" : "question" });
    if (l.stopReason) return this.finishStopped(l, base);
    // The process ended before a session id appeared on a resume: the session is gone. One fresh try with the thread as the brief.
    if (!fresh && !sessionSeen && !limit && !kick.retried) {
      return this.finish(l, {
        ...base, outcome: "resume_failed", status: "queued", retry: { fresh: true, retried: true, from: built.from },
        note: `${label} could not resume the earlier session. Starting a new one with this thread as the brief.`,
      });
    }
    if (limit) return this.finish(l, { ...base, outcome: "limit_hit", status: "failed", note: `${label} hit its usage limit. Reply to try again later.` });
    const text = (result as { text: string; is_error: boolean } | undefined)?.text.trim() ?? "";
    const isError = (result as { is_error: boolean } | undefined)?.is_error ?? true;
    if (text && !isError) {
      const asks = exit.code === 2;
      return this.finish(l, { ...base, outcome: asks ? "asked" : "synthesized", status: asks ? "question" : "replied", synth: { kind: asks ? "question" : "reply", text } });
    }
    const reason = text || stderrTail.at(-1) || (exit.signal ? `killed by ${exit.signal}` : `exit code ${exit.code ?? "unknown"}`);
    return this.finish(l, { ...base, outcome: "failed", status: "failed", note: `${label} stopped: ${reason.slice(0, 300)}. Reply to try again.` });
  }

  /** Ends a run that `stop`, `shutdown` or the hard cap ended. */
  private finishStopped(l: Live, base: { exitCode: number | null; denials?: string | undefined; denied?: string[] }): void {
    if (l.stopReason === "shutdown") return this.finish(l, { ...base, outcome: "interrupted", status: "failed", note: STOPPED_NOTE });
    if (l.stopReason === "cap") {
      return this.finish(l, { ...base, outcome: "stopped", status: "stopped", note: `${l.adapter.label} was stopped after ${Math.round(this.opt.maxMs / 60_000)} minutes, the longest a run may take. Reply to continue.` });
    }
    return this.finish(l, { ...base, outcome: "stopped", status: "stopped" });
  }

  private runOf(m: Message): string | undefined {
    return (this.d.store.db.prepare("SELECT run FROM messages WHERE id = ?").get(m.id) as { run: string | null } | undefined)?.run ?? undefined;
  }

  private finish(
    l: Live,
    f: {
      outcome: NonNullable<RunRow["outcome"]>;
      status: "queued" | "replied" | "question" | "failed" | "stopped";
      exitCode: number | null;
      note?: string;
      denials?: string | undefined;
      denied?: string[];
      synth?: { kind: "reply" | "question"; text: string };
      retry?: Kick;
    },
  ): void {
    const { inbox, store } = this.d;
    const run = l.run;
    store.transaction(() => {
      const added: Message[] = [];
      if (f.denied?.length) inbox.setRunDenials(run.id, f.denied);
      if (f.synth) {
        added.push(inbox.addMessage({
          thread: run.thread, sender: "agent", agent: run.agent, kind: f.synth.kind, body: f.synth.text, run: run.id,
          synthesized: true, workedMs: inbox.workedSinceOwner(run.thread),
        }));
      }
      if (f.note) added.push(inbox.addMessage({ thread: run.thread, sender: "system", kind: "note", body: f.note, run: run.id }));
      if (f.denials) added.push(inbox.addMessage({ thread: run.thread, sender: "system", kind: "note", body: f.denials, run: run.id }));
      inbox.endRun(run.id, f.outcome, f.exitCode);
      inbox.clearActivity(run.thread);
      if (!f.retry) inbox.setStatus(run.thread, f.status);
      inbox.publish(undefined, run.thread, added);
    });
    this.log(`run ${run.id} ended: ${f.outcome}`);
    if (f.retry) this.pending.set(run.thread, f.retry);
  }
}
