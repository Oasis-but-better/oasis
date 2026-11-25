// WorkerManager: the task state machine around the vendor adapters.
// queued → running(plan, build, check, pr) → prReady, with retrying, stuck, waiting, changesRequested, merged, stopped
// on the way (daemon/workers.md). Every state change is one transaction; frames go out through `tx.afterCommit`.

import { createHash } from "node:crypto";
import type {
  AgentLogEvent, FileChange, LogEvent, Phase, PlanLimit, PullRequest, Repo, Settings, Task, TaskStatus, WorkerEvent, WorkerProvider, Workspace,
} from "../contract/index.ts";
import { decisionsBrief } from "../agent/decisions.ts";
import type { Bus, Clock, LimitReader } from "../core/index.ts";
import { systemClock } from "../core/clock.ts";
import type { GitHub } from "../github/gh.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { hasRemote } from "../github/git.ts";
import type { Store, Tx } from "../store/index.ts";
import { runToEnd, spawnRunner, type ProcessRunner } from "./process.ts";
import { checkModel } from "./model.ts";
import { DEFAULT_MAX_WORKERS, LimitBook, nextReset, pickNext } from "./scheduler.ts";
import type { RunOutcome, WorkerRunAdapter } from "./types.ts";
import { truncate } from "./util.ts";
import { branchDiff, branchNumstat, commitAll, createWorktree } from "./worktree.ts";
import { criteriaTicks, evidenceEvents, excludePrDir, markPrContentSent, PR_DIR, type PrContent, prContentChanged, readPrContent } from "./prContent.ts";

export const MAX_CHECK_FAILURES = 3;

/**
 * Appended to every brief (and logged with it). Antigravity once ended its turn while its own build ran in the
 * background ("waiting for task-94"), so Oasis opened a PR before the work was done.
 */
export const WORKER_RULES = [
  "How to work:",
  "- Run every command in the foreground and wait for it to finish. Never end your turn while a command is still running.",
  "- Finish all the acceptance criteria before you stop. Stopping means you are done: Oasis then runs the check, commits anything left, pushes and opens or updates the PR.",
  `- In ${PR_DIR}/body.md, add a section "## Acceptance criteria" with every criterion as a task list item in the brief's order, by number: "- [x] 3. <criterion> — how you verified it" when it is done and verified, "- [ ] 3. <criterion> — what is missing" when it is not. Oasis marks the criteria from these boxes, so tick only what you checked.`,
  `- Write the PR description to ${PR_DIR}/body.md in the worktree, in Markdown: what changed, why, how you checked it, and the evidence. Save screenshots and recordings in ${PR_DIR}/ and embed each one as ![what it shows](./name.png). Oasis uploads them with the PR. ${PR_DIR}/ is never committed. To change the PR description later, edit that file and stop.`,
  "- Do not push, open or edit PRs yourself (no gh pr create or gh pr edit).",
  "- Stay inside this worktree and the repo. Do not read the home folder, shell history, other projects, or credential and config files outside the repo.",
  "- End with a short summary of what you changed and why. It is the PR description when there is no body.md.",
].join("\n");

export interface EnqueueInput {
  task: number;
  workspace: string;
  repo?: string;
  title: string;
  /** The lead's brief: goal, criteria, files likely touched, check command, what not to touch. */
  brief: string;
  criteria?: string[];
  provider?: WorkerProvider;
  /** Model flag value for the CLI. Absent = the workspace's default for that CLI, else the CLI's own. */
  model?: string;
  /** Branch name for the task's worktree. Default `task/<n>-<slug>`. */
  branch?: string;
  /** The plan task's own check command. Wins over the repo's check. */
  check?: string;
}

export interface ManagerDeps {
  store: Store;
  bus: Bus;
  adapters: Record<WorkerProvider, WorkerRunAdapter>;
  gh: GitHub;
  clock?: Clock;
  /** Runs checks and the one command of an "Allow once". Default: real processes. */
  run?: ProcessRunner;
  /** Secrets for a worker, as environment variables only. */
  env?: (provider: WorkerProvider) => Record<string, string>;
  /** Extra plan-limit readers (the adapters' own are always included). */
  limitReaders?: LimitReader[];
  /** Timer hooks for waking the queue at a limit reset. Tests pass a no-op. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void } | void;
  /** Time limit for one "Allow once" command. Default 5 minutes. */
  allowTimeoutMs?: number;
}

const ALLOW_TIMEOUT_MS = 300_000;

export function hashCommand(command: string): string {
  return createHash("sha256").update(command).digest("hex");
}

interface Rt {
  id: number;
  workspace: string;
  repoId?: string;
  title: string;
  brief: string;
  criteria: string[];
  provider: WorkerProvider;
  /** The model flag value this task runs with. Absent = none. */
  model?: string;
  worktree?: string;
  branch?: string;
  /** Branch name the lead chose; the worktree is created on it. */
  wantBranch?: string;
  /** The task's own check (from the plan); the repo's check when absent. */
  check?: string;
  base?: string;
  /** The adapter has a live vendor session for this task. */
  started: boolean;
  active: boolean;
  failures: number;
  retrying: boolean;
  /** Vendor sessions so far (handoff adds one). */
  sessions: number;
  pr?: number;
  summary: string;
  notes: string[];
  lastCheck?: { command: string; ok: boolean };
}

const PROVIDER_LABEL: Record<WorkerProvider, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity" };

export class WorkerManager {
  private readonly rts = new Map<number, Rt>();
  private readonly queue: number[] = [];
  /** `task:call` to the hash of the command on the approval card. */
  private readonly approvals = new Map<string, string>();
  private readonly drives = new Set<Promise<void>>();
  private readonly limitBook: LimitBook;
  private readonly clock: Clock;
  private readonly run: ProcessRunner;

  constructor(private readonly deps: ManagerDeps) {
    this.clock = deps.clock ?? systemClock;
    this.run = deps.run ?? spawnRunner;
    const readers: LimitReader[] = [
      ...(Object.values(deps.adapters) as WorkerRunAdapter[]).map((a) => ({ provider: a.provider, read: () => a.readLimits() })),
      ...(deps.limitReaders ?? []),
    ];
    this.limitBook = new LimitBook(deps.store, readers, (l: PlanLimit) =>
      deps.bus.emit("state", { entity: "plan_limit", id: l.group ? `${l.provider}:${l.group}` : l.provider, value: l }),
    );
  }

  // ---- Settings ----

  maxWorkers(): number {
    const n = this.deps.store.get<Settings>("settings", SETTINGS_ID)?.max_workers;
    return typeof n === "number" && n >= 1 ? Math.floor(n) : DEFAULT_MAX_WORKERS;
  }

  setMaxWorkers(n: number): void {
    if (!Number.isInteger(n) || n < 1) throw new Error("max_workers must be a whole number of 1 or more");
    const cur = this.deps.store.get<Settings>("settings", SETTINGS_ID);
    this.deps.store.transaction((tx) => {
      tx.upsert("settings", SETTINGS_ID, { ...(cur ?? {}), max_workers: n });
    });
    this.pump();
  }

  // ---- Public API ----

  /** Resolves when no run is in progress. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.drives.size > 0) await Promise.allSettled([...this.drives]);
  }

  /** Plan windows read outside a worker run, e.g. from the lead's Claude responses. */
  noteLimits(limits: PlanLimit[]): void {
    this.limitBook.put(limits);
  }

  async refreshLimits(provider?: WorkerProvider): Promise<PlanLimit[]> {
    return this.limitBook.refresh(provider);
  }

  /** The workspace's active decisions for a new worker's brief (daemon/agent-loop.md, "Decision log"). Empty when none. */
  private decisionsBlock(workspace: string): string {
    const log = this.deps.store.readEvents(`agent:${workspace}`) as AgentLogEvent[];
    const exportDoc = this.deps.store.get<{ decisions_export?: boolean }>("settings", "global")?.decisions_export === true;
    return decisionsBrief(log, exportDoc);
  }

  /** Add a task as `queued` and start it when a slot and plan headroom are free. */
  enqueue(i: EnqueueInput): void {
    const ws = this.workspace(i.workspace);
    const repo = this.repoOf(ws, i.repo);
    const provider = i.provider ?? ws.worker_provider;
    const model = checkModel(i.model) ?? this.workspaceModel(i.workspace, provider);
    const rt: Rt = {
      id: i.task, workspace: i.workspace, repoId: repo?.id, title: i.title, brief: [i.brief, WORKER_RULES, this.decisionsBlock(i.workspace)].filter(Boolean).join("\n\n"),
      criteria: i.criteria ?? [], provider, started: false, active: false, failures: 0, retrying: false,
      sessions: 1, summary: "", notes: [], ...(model ? { model } : {}), ...(i.branch ? { wantBranch: i.branch } : {}),
      ...(i.check?.trim() ? { check: i.check.trim() } : {}),
    };
    this.rts.set(rt.id, rt);
    const task: Task = {
      id: i.task, workspace: i.workspace, ...(repo ? { repo: repo.id } : {}), title: i.title, branch: "",
      check_command: rt.check ?? repo?.check ?? "", status: { kind: "queued" }, turn: 0,
      criteria: rt.criteria.map((text) => ({ text, done: false })), provider, ...(model ? { model } : {}),
    };
    this.deps.store.transaction((tx) => {
      tx.upsert("tasks", String(task.id), task, task.workspace);
      this.emitTask(tx, task);
    });
    this.log(rt.id, { type: "message", role: "user", text: rt.brief });
    this.queue.push(rt.id);
    this.pump();
  }

  /** Daemon restart: runs that were live cannot continue; queued tasks go back in line. */
  recover(): void {
    for (const t of this.deps.store.list<Task>("tasks")) {
      if (t.status.kind === "running" || t.status.kind === "retrying") {
        this.setStatus(t.id, { kind: "stuck", reason: "The daemon restarted while the worker was running" });
      } else if (t.status.kind === "queued" && !this.queue.includes(t.id)) {
        this.queue.push(t.id);
      }
    }
    this.pump();
  }

  /** Start queued tasks while slots and plan headroom allow. */
  pump(): void {
    const running = [...this.rts.values()].filter((r) => r.active).length;
    const now = this.clock.now();
    const limits = this.limitBook.all();
    const queued = this.queue.map((id) => ({ task: id, provider: this.rt(id).provider }));
    for (const q of pickNext(queued, running, this.maxWorkers(), limits, now)) {
      this.queue.splice(this.queue.indexOf(q.task), 1);
      this.launchDrive(this.rt(q.task));
    }
    // Wake the queue when the earliest blocking window resets.
    const waiting = queued.filter((q) => this.queue.includes(q.task));
    let wake: Date | null = null;
    for (const q of waiting) {
      const r = nextReset(limits, q.provider, now);
      if (r && (!wake || r < wake)) wake = r;
    }
    if (wake) {
      const ms = Math.max(1000, wake.getTime() - now.getTime() + 1000);
      const t = (this.deps.setTimer ?? ((fn, d) => setTimeout(fn, d)))(() => void this.refreshLimits().then(() => this.pump()), ms);
      t?.unref?.();
    }
  }

  /** Stop one task. The branch and worktree stay. */
  async stopTask(task: number): Promise<void> {
    const rt = this.rts.get(task) ?? this.load(task);
    const qi = this.queue.indexOf(task);
    if (qi >= 0) this.queue.splice(qi, 1);
    this.setStatus(task, { kind: "stopped" });
    if (rt?.active) await this.deps.adapters[rt.provider].stop(task);
    if (rt) rt.notes = [];
  }

  /** `workspace.archive` with "stop workers". */
  async stop(workspace: string): Promise<void> {
    for (const t of this.deps.store.list<Task>("tasks", workspace)) {
      if (!["merged", "stopped", "prReady"].includes(t.status.kind)) await this.stopTask(t.id);
    }
  }

  /** `workspace.archive` with "finish": wait for runs in this workspace to end. */
  async finish(workspace: string): Promise<void> {
    const mine = [...this.rts.values()].filter((r) => r.workspace === workspace && r.active).length;
    if (mine > 0) await this.idle();
  }

  /** Give a task a new message: after an answer, a note, a retry or a change request. */
  resume(task: number, message: string): void {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt) throw new Error(`unknown task ${task}`);
    if (rt.active) {
      rt.notes.push(message);
      return;
    }
    rt.failures = 0;
    this.launchDrive(rt, message);
  }

  /** The user's "Retry" on a stuck task. Goes back in line like a new task. */
  retry(task: number, note?: string, model?: string): void {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt) throw new Error(`unknown task ${task}`);
    if (model !== undefined) this.setModel(rt, checkModel(model) ?? this.workspaceModel(rt.workspace, rt.provider));
    rt.failures = 0;
    rt.retrying = false;
    this.setStatus(task, { kind: "queued" });
    if (note) rt.notes.push(note);
    if (!this.queue.includes(task)) this.queue.push(task);
    this.pump();
  }

  private workspaceModel(workspace: string, provider: WorkerProvider): string | undefined {
    return this.deps.store.get<Workspace>("workspaces", workspace)?.worker_models?.[provider]
      ?? this.deps.store.get<Settings>("settings", SETTINGS_ID)?.worker_models?.[provider];
  }

  /** Change the model of a task's next run and show it on the Task. */
  private setModel(rt: Rt, model: string | undefined): void {
    if (model) rt.model = model;
    else delete rt.model;
    this.deps.adapters[rt.provider].setModel?.(rt.id, model);
    this.deps.store.transaction((tx) => {
      const t = tx.get<Task>("tasks", String(rt.id));
      if (!t) return;
      const { model: _old, ...rest } = t;
      const next: Task = model ? { ...rest, model } : rest;
      tx.upsert("tasks", String(rt.id), next, t.workspace);
      this.emitTask(tx, next);
    });
  }

  /** The lead adds to the acceptance criteria. */
  addCriteria(task: number, criteria: string[]): void {
    const rt = this.rt(task);
    rt.criteria.push(...criteria);
    this.deps.store.transaction((tx) => {
      const t = tx.get<Task>("tasks", String(task));
      if (!t) return;
      const next: Task = { ...t, criteria: [...t.criteria, ...criteria.map((text) => ({ text, done: false }))] };
      tx.upsert("tasks", String(task), next, t.workspace);
      this.emitTask(tx, next);
    });
  }

  /** The lead's `run_check`: run the repo check in the task's worktree now, and log it. */
  async checkNow(task: number): Promise<{ command: string | null; ok: boolean; output: string }> {
    const rt = this.rt(task);
    const command = this.checkOf(rt);
    if (!command || command.trim() === "") return { command: null, ok: true, output: "" };
    const r = await runToEnd(this.run, { cmd: "/bin/sh", args: ["-c", command], cwd: this.worktreeOf(task) });
    const ok = r.code === 0;
    this.log(task, { type: "check", command, ok, summary: ok ? "passed" : `failed (exit ${r.code ?? "?"})`, ...(r.output ? { output: truncate(r.output) } : {}) });
    return { command, ok, output: r.output };
  }

  /** A new session on the same branch with another provider. Shows as "Session 2 · Codex". */
  async handoff(task: number, to: WorkerProvider, note?: string): Promise<void> {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt?.worktree || !rt.base) throw new Error(`task ${task} has no worktree to hand off`);
    if (rt.active) {
      await this.deps.adapters[rt.provider].stop(task);
      await this.idle();
    }
    const diff = await branchDiff(rt.worktree, rt.base).catch(() => "");
    const old = this.deps.store.readEvents(`worker:${task}`).filter((e) => e.type === "message" && (e as { role?: string }).role === "assistant");
    const said = old.slice(-3).map((e) => (e as { text: string }).text).join("\n\n");
    const brief = [
      rt.brief,
      `## Work so far (session ${rt.sessions}, ${PROVIDER_LABEL[rt.provider]})`,
      truncate(rt.summary || said || "(no summary)", 3000),
      `## git diff ${rt.base}...${rt.branch}`,
      truncate(diff || "(no changes yet)", 20_000),
      ...(note ? ["## Review note", note] : []),
    ].join("\n\n");
    rt.provider = to;
    delete rt.model;
    rt.sessions += 1;
    rt.started = false;
    rt.brief = brief;
    rt.failures = 0;
    this.deps.store.transaction((tx) => {
      const t = tx.get<Task>("tasks", String(task));
      if (t) {
        const { model: _old, ...rest } = t;
        const model = this.workspaceModel(rt.workspace, to);
        if (model) rt.model = model;
        const next: Task = { ...rest, provider: to, ...(model ? { model } : {}) };
        tx.upsert("tasks", String(task), next, t.workspace);
        this.emitTask(tx, next);
      }
    });
    this.log(task, { type: "phase", phase: "build", summary: `Session ${rt.sessions} · ${PROVIDER_LABEL[to]}`, provider: to });
    this.launchDrive(rt);
  }

  /** A merge made this task's branch conflict (stream F's `autoRebase` reports it). Back to the worker. */
  onRebaseConflict(r: { task: number; branch: string; pr?: number; detail?: string }): void {
    const rt = this.rts.get(r.task) ?? this.load(r.task);
    if (!rt) return;
    const pr = r.pr ?? rt.pr;
    if (pr !== undefined) this.setStatus(r.task, { kind: "changesRequested", pr });
    const base = rt.base ?? "the default branch";
    this.log(r.task, { type: "message", role: "user", text: `Rebase onto ${base} conflicted: ${firstLines(r.detail ?? "", 5)}` });
    this.resume(r.task, `Another PR merged and your branch now conflicts with ${base}. Run \`git fetch origin && git rebase origin/${base}\`, resolve the conflicts, finish the rebase, then stop.`);
  }

  // ---- Approvals ----

  /** The blocked command of an `approval_needed` event, from the log. */
  /**
   * The worker's call id for an approval. The lead names its card freely, so a card id that matches no
   * `approval_needed` resolves to the task's latest one.
   */
  resolveApproval(task: number, call: string): string {
    const needed = this.deps.store.readEvents(`worker:${task}`).filter((e) => e.type === "approval_needed") as unknown as { call: string }[];
    if (needed.some((e) => e.call === call)) return call;
    const latest = needed.at(-1);
    if (!latest) throw new Error(`no approval waiting on task ${task}`);
    return latest.call;
  }

  approvalCommand(task: number, call: string): string {
    const ev = this.deps.store.readEvents(`worker:${task}`).reverse().find((e) => e.type === "approval_needed" && (e as { call: string }).call === call);
    if (!ev) throw new Error(`no approval ${call} on task ${task}`);
    return (ev as unknown as { command: string }).command;
  }

  worktreeOf(task: number): string {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt?.worktree) throw new Error(`task ${task} has no worktree`);
    return rt.worktree;
  }

  /**
   * Runs the one command in the worktree (outside any vendor sandbox: the user allowed it).
   * Runs exactly the string the approval card showed: its hash was stored when the card was made.
   * Environment is the allowlist only. A timeout kills the whole process group.
   */
  async runAllowed(task: number, command: string, call?: string): Promise<{ code: number | null; output: string }> {
    if (call !== undefined) {
      const stored = this.approvals.get(`${task}:${call}`);
      if (!stored) throw new Error(`approval ${call} on task ${task} is no longer valid; ask the worker to try again`);
      if (stored !== hashCommand(command)) throw new Error(`the command of approval ${call} changed since the card was shown; refusing to run it`);
    }
    const p = this.run({ cmd: "/bin/sh", args: ["-c", command], cwd: this.worktreeOf(task), killGraceMs: 2000 });
    const timer = setTimeout(() => p.kill(), this.deps.allowTimeoutMs ?? ALLOW_TIMEOUT_MS);
    try {
      let out = "";
      for await (const line of p.lines) if (out.length < 200_000) out += line + "\n";
      const exit = await p.exited;
      return { code: exit.code, output: (out + p.stderr()).slice(0, 200_000) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Tx-side of an answer: log the message, mark the task running again. The worker resumes after commit. */
  answerApproval(tx: Tx, task: number, events: WorkerEvent[], message: string): void {
    for (const ev of events) this.logIn(tx, task, ev);
    this.statusIn(tx, task, { kind: "running", phase: "build" });
    tx.afterCommit(() => this.resume(task, message));
  }

  /** `pr.request_changes` with the same provider, or a handoff with another. */
  requestChangesIn(tx: Tx, task: number, pr: number, message: string, provider?: WorkerProvider): void {
    this.logIn(tx, task, { type: "message", role: "user", text: message });
    this.statusIn(tx, task, { kind: "changesRequested", pr });
    const rt = this.rts.get(task) ?? this.load(task);
    tx.afterCommit(() => {
      if (!rt) return;
      rt.pr = pr;
      if (provider && provider !== rt.provider) void this.handoff(task, provider, message).catch((e) => this.stuck(task, errText(e)));
      else this.resume(task, message);
    });
  }

  // ---- The run loop ----

  private launchDrive(rt: Rt, message?: string): void {
    rt.active = true;
    const p: Promise<void> = this.drive(rt, message)
      .catch((e) => this.stuck(rt.id, errText(e)))
      .finally(() => {
        rt.active = false;
        this.drives.delete(p);
        void this.refreshLimits(rt.provider).finally(() => this.pump());
      });
    this.drives.add(p);
  }

  private async drive(rt: Rt, first?: string): Promise<void> {
    const adapter = (): WorkerRunAdapter => this.deps.adapters[rt.provider];
    let message = first;
    let fresh = true;
    for (;;) {
      if (!rt.started) await this.begin(rt, message);
      else {
        this.noteRun(rt);
        // A new run of a session that had stopped (a note, an answer, a lead resume): the app shows it as a restart.
        if (fresh) this.log(rt.id, { type: "phase", phase: "build", summary: "Worker resumed", provider: rt.provider });
        await adapter().send(rt.id, [message, ...rt.notes.splice(0)].filter(Boolean).join("\n\n"));
      }
      fresh = false;
      const outcome = await this.consume(rt);
      const next = await this.settle(rt, outcome);
      if (next === null) return;
      message = next;
    }
  }

  /** First run: worktree, status, adapter start. `message` (a retry's note) joins the brief. */
  private async begin(rt: Rt, message?: string): Promise<void> {
    const ws = this.workspace(rt.workspace);
    const repo = this.repoOf(ws, rt.repoId);
    if (!repo) throw new Error(`workspace ${ws.id} has no repo for task ${rt.id}`);
    if (!rt.worktree) {
      const wt = await createWorktree({
        repoPath: repo.path, workspaceFolder: ws.folder, task: rt.id, title: rt.title, defaultBranch: repo.default_branch,
        ...(rt.wantBranch ? { branch: rt.wantBranch } : {}),
      });
      rt.worktree = wt.path;
      rt.branch = wt.branch;
      excludePrDir(wt.path);
      rt.base = wt.base;
      this.deps.store.transaction((tx) => {
        const t = tx.get<Task>("tasks", String(rt.id));
        if (t) {
          const next = { ...t, branch: wt.branch };
          tx.upsert("tasks", String(rt.id), next, t.workspace);
          this.emitTask(tx, next);
        }
      });
    }
    this.noteRun(rt);
    this.setStatus(rt.id, { kind: "running", phase: "plan" });
    this.log(rt.id, { type: "phase", phase: "plan", summary: "Worker started", provider: rt.provider });
    const settings = this.deps.store.get<Settings>("settings", SETTINGS_ID);
    rt.started = true;
    await this.deps.adapters[rt.provider].start({
      task: rt.id,
      cwd: rt.worktree,
      brief: [rt.brief, ...(message ? [message] : []), ...rt.notes.splice(0)].join("\n\n"),
      env: this.deps.env?.(rt.provider) ?? {},
      ...(rt.model ? { model: rt.model } : {}),
      ...(settings?.context_limit ? { contextLimit: settings.context_limit } : {}),
    });
  }

  /** Sets each criterion's `done` from the worker's ticked boxes in body.md (criterion number → ticked). */
  private markCriteria(tx: Tx, task: number, ticks: Map<number, boolean>): void {
    if (ticks.size === 0) return;
    const t = tx.get<Task>("tasks", String(task));
    if (!t) return;
    const next: Task = { ...t, criteria: t.criteria.map((c, i) => ({ ...c, done: ticks.get(i + 1) ?? c.done })) };
    tx.upsert("tasks", String(task), next, t.workspace);
    this.emitTask(tx, next);
  }

  private noteRun(rt: Rt): void {
    this.deps.store.transaction((tx) => {
      const t = tx.get<Task>("tasks", String(rt.id));
      if (!t) return;
      // A resumed task works again: a stale "PR ready" or "stuck" would tell the app it is finished.
      const next: Task = { ...t, turn: t.turn + 1, status: ["waiting", "prReady", "stuck", "stopped"].includes(t.status.kind) ? { kind: "running", phase: "build" } : t.status };
      tx.upsert("tasks", String(rt.id), next, t.workspace);
      this.emitTask(tx, next);
    });
  }

  private async consume(rt: Rt): Promise<RunOutcome> {
    const adapter = this.deps.adapters[rt.provider];
    for await (const ev of adapter.events(rt.id)) this.record(rt, ev);
    return adapter.result(rt.id);
  }

  /** One worker event into the log, and the task's phase when the stream shows it. */
  private record(rt: Rt, ev: WorkerEvent): void {
    this.log(rt.id, ev);
    if (ev.type === "approval_needed") this.approvals.set(`${rt.id}:${ev.call}`, hashCommand(ev.command));
    if (ev.type === "usage") {
      this.deps.store.addUsage(`worker:${rt.id}`, { provider: rt.provider, tokens_in: ev.tokens_in, tokens_out: ev.tokens_out, limit_state: ev.limit_state });
    }
    if (ev.type === "message" && ev.role === "assistant") rt.summary = ev.text;
    if (ev.type === "tool_call") {
      const st = this.deps.store.get<Task>("tasks", String(rt.id))?.status;
      if (!rt.retrying && st && (st.kind === "changesRequested" || (st.kind === "running" && st.phase === "plan"))) {
        this.setPhase(rt, "build", "Writing code");
      }
    }
  }

  /** Decide what a finished run means. Returns the next message for the worker, or null when the loop ends. */
  private async settle(rt: Rt, o: RunOutcome): Promise<string | null> {
    if (o.stopped) return null;
    if (o.failed) {
      if (o.failure === "rate_limit") {
        this.setStatus(rt.id, { kind: "queued" });
        if (!this.queue.includes(rt.id)) this.queue.push(rt.id);
        rt.started = true; // the vendor session survives: the next run resumes it
        await this.refreshLimits(rt.provider);
        return null;
      }
      this.stuck(rt.id, o.failure === "auth" ? `${PROVIDER_LABEL[rt.provider]} needs you to sign in again` : `${PROVIDER_LABEL[rt.provider]} failed (${o.failure ?? "error"})`);
      this.report(rt);
      return null;
    }
    const blocked = o.blocked[0];
    if (blocked) {
      this.setStatus(rt.id, { kind: "waiting", command: blocked.command });
      this.report(rt);
      return null;
    }
    if (!o.finished) {
      this.stuck(rt.id, "The worker ended without a result");
      this.report(rt);
      return null;
    }
    if (o.summary) rt.summary = o.summary;
    if (rt.notes.length > 0) return rt.notes.splice(0).join("\n\n");

    excludePrDir(this.worktreeOf(rt.id)); // worktrees made before Oasis wrote the exclude
    await commitAll(this.worktreeOf(rt.id), `Task ${rt.id}: ${rt.title}`);
    const checked = await this.runChecks(rt);
    if (checked !== "ok") return checked === "stuck" ? null : checked.retry;
    await this.openOrUpdatePr(rt);
    return null;
  }

  /** "ok", "stuck" (third failure), or the message that sends the worker back. */
  private async runChecks(rt: Rt): Promise<"ok" | "stuck" | { retry: string }> {
    const command = this.checkOf(rt);
    if (!command || command.trim() === "" || /^not set$/i.test(command.trim())) return "ok";
    this.setPhase(rt, "check", `Running ${command}`);
    const r = await runToEnd(this.run, { cmd: "/bin/sh", args: ["-c", command], cwd: this.worktreeOf(rt.id) });
    const ok = r.code === 0;
    const out = r.output;
    this.log(rt.id, {
      type: "check", command, ok,
      summary: ok ? "passed" : `failed (exit ${r.code ?? "?"})`,
      ...(out ? { output: truncate(out) } : {}),
    });
    rt.lastCheck = { command, ok };
    if (ok) {
      rt.retrying = false;
      rt.failures = 0;
      return "ok";
    }
    rt.failures += 1;
    if (rt.failures >= MAX_CHECK_FAILURES) {
      this.stuck(rt.id, `${MAX_CHECK_FAILURES} failed checks: ${command}`);
      this.report(rt);
      return "stuck";
    }
    rt.retrying = true;
    this.setStatus(rt.id, { kind: "retrying", attempt: rt.failures });
    this.log(rt.id, { type: "retry", attempt: rt.failures });
    return { retry: `The check \`${command}\` failed (failure ${rt.failures} of ${MAX_CHECK_FAILURES}). Fix the cause, then stop.\n\n${truncate(out, 6000)}` };
  }

  private async openOrUpdatePr(rt: Rt): Promise<void> {
    const ws = this.workspace(rt.workspace);
    const repo = this.repoOf(ws, rt.repoId);
    if (!repo || !rt.worktree || !rt.branch || !rt.base) throw new Error(`task ${rt.id} is missing its repo or worktree`);
    this.setPhase(rt, "pr", rt.pr ? "Updating the pull request" : "Opening the pull request");
    const remote = await hasRemote(repo.path);
    const body = prBody(rt);
    const content = readPrContent(rt.worktree, rt.id);
    const oasisCheck = rt.lastCheck ? `${rt.lastCheck.ok ? "Passed" : "Failed"}: ${rt.lastCheck.command}` : "No check set";
    let number: number | undefined;
    let files: FileChange[] = [];
    let sent: PrContent | undefined; // the description that went out this time, if any
    const existing = rt.pr ? this.deps.store.get<PullRequest>("prs", String(rt.pr)) : undefined;
    // The branch may already have an open PR (the worker continued someone's branch): adopt it, do not open another.
    const adopt = !existing && remote
      ? (await this.deps.gh.listPrs(repo.id).catch(() => [])).find((p) => p.branch === rt.branch)?.number
      : undefined;
    if (remote) {
      if (existing || adopt !== undefined) {
        number = existing ? existing.number ?? existing.id : (adopt as number);
        // The body changes only when the worker's body.md changed. Otherwise push only: the user may have edited the
        // description on GitHub (Oasis once overwrote a worker's screenshots 30 s after it added them).
        const fresh = content && prContentChanged(content) ? content : undefined;
        await this.deps.gh.updatePr({ cwd: rt.worktree, repo: repo.id, number, branch: rt.branch, ...(fresh ? { content: fresh } : {}) });
        if (fresh) { markPrContentSent(fresh); sent = fresh; }
      } else {
        number = await this.deps.gh.openPr({ cwd: rt.worktree, repo: repo.id, branch: rt.branch, base: rt.base, title: rt.title, body, ...(content ? { content } : {}) });
        if (content) { markPrContentSent(content); sent = content; }
      }
      files = (await this.deps.gh.diffPr(repo.id, number).catch(() => [])).map(({ path, added, removed }) => ({ path, added, removed }));
    } else {
      files = parseNumstat(await branchNumstat(rt.worktree, rt.base));
      if (content && prContentChanged(content)) { markPrContentSent(content); sent = content; }
    }
    const touchesUi = files.some((f) => /\.(swift|tsx|jsx|vue|svelte|css|scss|html)$/.test(f.path));
    const id = existing?.id ?? this.nextPrId();
    const pr: PullRequest = {
      id, workspace: rt.workspace, task: rt.id, repo: repo.id, ...(number !== undefined ? { number } : {}),
      title: rt.title, branch: rt.branch, summary: rt.summary, oasis_check: oasisCheck, files, state: "open", touches_ui: touchesUi,
      base: rt.base, ...(number !== undefined ? { url: `https://github.com/${repo.id}/pull/${number}` } : {}),
      ...(content ? { body: content.body } : existing?.body ? { body: existing.body } : {}),
      ...(existing?.checks ? { checks: existing.checks } : {}), ...(existing?.review ? { review: existing.review } : {}),
    };
    const evidence = sent ? evidenceEvents(sent, (k, d) => this.deps.store.putBlob(k, d)) : [];
    rt.pr = id;
    this.deps.store.transaction((tx) => {
      tx.upsert("prs", String(id), pr, rt.workspace);
      tx.afterCommit(() => this.deps.bus.emit("state", { entity: "pr", id: String(id), value: pr }));
      this.logIn(
        tx, rt.id,
        existing
          ? { type: "pr_updated", pr: id, summary: rt.summary || "The worker pushed again" }
          : { type: "pr_opened", pr: id, repo: repo.id, branch: rt.branch as string, files: files.length, check: oasisCheck, touches_ui: touchesUi },
      );
      for (const e of evidence) this.logIn(tx, rt.id, e);
      if (content) this.markCriteria(tx, rt.id, criteriaTicks(content.body));
      this.statusIn(tx, rt.id, { kind: "prReady", pr: id });
    });
    this.report(rt);
  }

  /**
   * PRs opened before Oasis kept the description: fill `body`, `base` and `url`, and log the evidence of the
   * description last sent, from the worktree. Runs once at start; a PR that already has a body is left alone.
   */
  backfillPrContent(): void {
    for (const pr of this.deps.store.list<PullRequest>("prs")) {
      if (pr.body !== undefined || pr.state !== "open") continue;
      const rt = this.rts.get(pr.task) ?? this.load(pr.task);
      if (!rt?.worktree) continue;
      const content = readPrContent(rt.worktree, pr.task);
      if (!content) continue;
      const evidence = evidenceEvents(content, (k, d) => this.deps.store.putBlob(k, d));
      const next: PullRequest = {
        ...pr, body: content.body, ...(rt.base ? { base: rt.base } : {}),
        ...(pr.number !== undefined && pr.repo ? { url: `https://github.com/${pr.repo}/pull/${pr.number}` } : {}),
      };
      this.deps.store.transaction((tx) => {
        tx.upsert("prs", String(pr.id), next, pr.workspace);
        tx.afterCommit(() => this.deps.bus.emit("state", { entity: "pr", id: String(pr.id), value: next }));
        for (const e of evidence) this.logIn(tx, pr.task, e);
      });
    }
  }

  // ---- State writes ----

  private nextPrId(): number {
    return this.deps.store.list<PullRequest>("prs").reduce((m, p) => Math.max(m, p.id), 0) + 1;
  }

  private emitTask(tx: Tx, task: Task): void {
    tx.afterCommit(() => this.deps.bus.emit("state", { entity: "task", id: String(task.id), value: task }));
  }

  private statusIn(tx: Tx, task: number, status: TaskStatus): void {
    const t = tx.get<Task>("tasks", String(task));
    if (!t) return;
    const next = { ...t, status };
    tx.upsert("tasks", String(task), next, t.workspace);
    this.emitTask(tx, next);
  }

  setStatus(task: number, status: TaskStatus): void {
    this.deps.store.transaction((tx) => this.statusIn(tx, task, status));
  }

  private stuck(task: number, reason: string): void {
    this.setStatus(task, { kind: "stuck", reason });
  }

  private setPhase(rt: Rt, phase: Phase, summary: string): void {
    this.deps.store.transaction((tx) => {
      this.logIn(tx, rt.id, { type: "phase", phase, summary, provider: rt.provider });
      if (!rt.retrying) this.statusIn(tx, rt.id, { kind: "running", phase });
    });
  }

  private logIn(tx: Tx, task: number, ev: WorkerEvent): LogEvent {
    const le = tx.appendEvent(`worker:${task}`, ev);
    tx.afterCommit(() => {
      this.deps.bus.emit("event", le);
      this.deps.bus.emit("worker", { task, event: ev });
    });
    return le;
  }

  private log(task: number, ev: WorkerEvent, extra?: (tx: Tx) => void): LogEvent {
    return this.deps.store.transaction((tx) => {
      const le = this.logIn(tx, task, ev);
      extra?.(tx);
      return le;
    });
  }

  /** Wakes the lead agent: this task needs it. */
  private report(rt: Rt): void {
    this.deps.store.transaction((tx) => {
      const le = tx.appendEvent(`agent:${rt.workspace}`, { type: "worker_report", tasks: [rt.id] });
      tx.afterCommit(() => this.deps.bus.emit("event", le));
    });
  }

  // ---- Lookups ----

  private workspace(id: string): Workspace {
    const ws = this.deps.store.get<Workspace>("workspaces", id);
    if (!ws) throw new Error(`unknown workspace: ${id}`);
    return ws;
  }

  private repoOf(ws: Workspace, id?: string): Repo | undefined {
    return id ? ws.repos.find((r) => r.id === id) : ws.repos[0];
  }

  private rt(id: number): Rt {
    const rt = this.rts.get(id) ?? this.load(id);
    if (!rt) throw new Error(`unknown task ${id}`);
    return rt;
  }

  /** Rebuild a task's runtime state from the store after a restart. The vendor session is gone: the next run starts fresh. */
  /** The task's own check, else its repo's check, else null. */
  private checkOf(rt: Rt): string | null {
    return rt.check ?? this.repoOf(this.workspace(rt.workspace), rt.repoId)?.check ?? null;
  }

  private load(id: number): Rt | undefined {
    const t = this.deps.store.get<Task>("tasks", String(id));
    if (!t) return undefined;
    const events = this.deps.store.readEvents(`worker:${id}`);
    const brief = events.find((e) => e.type === "message" && (e as { role?: string }).role === "user") as { text?: string } | undefined;
    const prs = this.deps.store.list<PullRequest>("prs", t.workspace).find((p) => p.task === id);
    const ws = this.deps.store.get<Workspace>("workspaces", t.workspace);
    const repo = ws ? this.repoOf(ws, t.repo) : undefined;
    const rt: Rt = {
      id, workspace: t.workspace, repoId: t.repo, title: t.title, brief: brief?.text ?? t.title,
      criteria: t.criteria.map((c) => c.text), provider: t.provider, ...(t.model ? { model: t.model } : {}), started: false, active: false, failures: 0,
      retrying: false, sessions: 1, summary: "", notes: [], ...(prs ? { pr: prs.id } : {}),
      ...(t.check_command && t.check_command !== repo?.check ? { check: t.check_command } : {}),
      ...(ws && t.branch ? { worktree: `${ws.folder}/.worktrees/task-${id}`, branch: t.branch, base: repo?.default_branch } : {}),
    };
    this.rts.set(id, rt);
    return rt;
  }
}

function prBody(rt: Rt): string {
  const lines = [rt.summary || `Task ${rt.id}: ${rt.title}`];
  if (rt.criteria.length > 0) lines.push("", "Acceptance criteria:", ...rt.criteria.map((c) => `- [ ] ${c}`));
  lines.push("", `Opened by Oasis from task ${rt.id}.`);
  return lines.join("\n");
}

function parseNumstat(text: string): FileChange[] {
  const out: FileChange[] = [];
  for (const line of text.split("\n")) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (m) out.push({ path: m[3] as string, added: Number(m[1]) || 0, removed: Number(m[2]) || 0 });
  }
  return out;
}

function firstLines(text: string, n: number): string {
  return text.split("\n").slice(0, n).join(" ").slice(0, 300);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
