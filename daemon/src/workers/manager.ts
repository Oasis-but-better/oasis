// WorkerManager: the task state machine around the vendor adapters.
// queued → running(plan, build, check, pr) → prReady, with retrying, stuck, waiting, changesRequested, merged, stopped
// on the way (daemon/workers.md). Every state change is one transaction; frames go out through `tx.afterCommit`.

import type {
  AgentLogEvent, ApprovalScope, FileChange, LogEvent, PermissionMode, Phase, PlanLimit, PullRequest, Repo, RunDiff, Settings, Task, TaskRequest, TaskStatus, WorkerEvent, WorkerProvider, Workspace,
} from "../contract/index.ts";
import { isActiveProvider } from "../contract/index.ts";
import { oasisNote } from "../skills/skills.ts";
import { decisionsBrief } from "../agent/decisions.ts";
import type { Bus, Clock, LimitReader, WorkerStartSpec } from "../core/index.ts";
import { systemClock } from "../core/clock.ts";
import type { GitHub } from "../github/gh.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import { hasRemote } from "../github/git.ts";
import type { Store, Tx } from "../store/index.ts";
import { runToEnd, spawnRunner, type ProcessRunner } from "./process.ts";
import { checkModel } from "./model.ts";
import { DEFAULT_MAX_WORKERS, LimitBook, limitId, nextReset, pickNext } from "./scheduler.ts";
import type { RunOutcome, WorkerRunAdapter } from "./types.ts";
import { truncate } from "./util.ts";
import { branchDiff, branchNumstat, commitAll, createWorktree } from "./worktree.ts";
import { checkpointScope, pruneRefs, pruneTask, recordCheckpoint, revertToCheckpoint, runDiff, scopePrefix } from "./checkpoint.ts";
import { criteriaTicks, evidenceEvents, excludePrDir, markPrContentSent, PR_DIR, type PrContent, prContentChanged, readPrContent } from "./prContent.ts";

export const MAX_CHECK_FAILURES = 3;

/** Statuses a new run of a task leaves for `running` (a queued resume counts only once the session exists). */
const RESTART_KINDS: string[] = ["waiting", "waitingLimit", "prReady", "stuck", "stopped"];
/** Statuses where no worker process runs for the task: its task token is revoked. */
const RUN_ENDED: string[] = ["prReady", "stuck", "waitingLimit", "merged", "stopped"];

/** A usage-limit stop with no known reset time waits this long before the task tries again. */
export const DEFAULT_LIMIT_WAIT_MS = 15 * 60_000;

/** A window counts as the reason for a limit stop when it is this full. */
const FULL_WINDOW = 0.99;

/** The worker's next message when its task resumes after a usage limit reset. */
export const LIMIT_RESUME_NOTE = "Your usage limit has reset. Continue the task from where you stopped.";

/**
 * Appended to every brief (and logged with it). Antigravity once ended its turn while its own build ran in the
 * background ("waiting for task-94"), so Oasis opened a PR before the work was done.
 */
export const WORKER_RULES = [
  "How to work:",
  "- Run every command in the foreground and wait for it to finish. Never end your turn while a command is still running.",
  "- To check UI work, build and run it: xcodebuild and xcrun simctl for iOS (screenshots with xcrun simctl io booted screenshot), the browser for web. Run simulator, Xcode and gh commands one at a time, not chained or piped. If one fails because of the sandbox (for example \"CoreSimulatorService connection became invalid\"), run it again asking for escalated permissions.",
  "- Finish all the acceptance criteria before you stop. Stopping means you are done: Oasis then runs the check, commits anything left, pushes and opens or updates the PR.",
  `- In ${PR_DIR}/body.md, add a section "## Acceptance criteria" with every criterion as a task list item in the brief's order, by number: "- [x] 3. <criterion> — how you verified it" when it is done and verified, "- [ ] 3. <criterion> — what is missing" when it is not. Oasis marks the criteria from these boxes, so tick only what you checked.`,
  `- Write the PR description to ${PR_DIR}/body.md in the worktree, in Markdown: what changed, why, how you checked it, and the evidence. Save screenshots and recordings in ${PR_DIR}/ and embed each one as ![what it shows](./name.png). Oasis uploads them with the PR. ${PR_DIR}/ is never committed. To change the PR description later, edit that file and stop.`,
  "- Do not push, open or edit PRs yourself (no gh pr create or gh pr edit).",
  "- Use `oasis run <profile>` for anything that needs environment values (API keys, URLs, test accounts). Never look for the values: not in files, shell history or the Keychain. If a profile is missing or unapproved, say so in your summary.",
  "- Stay inside this worktree and the repo. Do not read the home folder, shell history, other projects, or credential and config files outside the repo. The one exception: read the Oasis skills in ~/.oasis/skills (never write there).",
  "- End with a short summary of what you changed and why. It is the PR description when there is no body.md.",
].join("\n");

export interface EnqueueInput {
  task: number;
  /** The playbook (daemon/playbooks.md). Absent = `feature`. Its path goes in the Oasis note at the top of the brief. */
  playbook?: string;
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
  /** Who answers the worker's permission requests (docs/protocol.md, "Permission modes"). Absent = `auto`. */
  permission?: PermissionMode;
}

export interface ManagerDeps {
  store: Store;
  bus: Bus;
  /** One adapter per worker CLI this Mac can run. A CLI that is not installed has none. */
  adapters: Partial<Record<WorkerProvider, WorkerRunAdapter>>;
  gh: GitHub;
  clock?: Clock;
  /** Runs checks and the one command of an "Allow once". Default: real processes. */
  run?: ProcessRunner;
  /** Secrets for a worker, as environment variables only. */
  env?: (provider: WorkerProvider) => Record<string, string>;
  /** Extra environment per task, merged over `env` at every launch: `OASIS_TASK_TOKEN` and `OASIS_PORT` for `oasis run`. */
  taskEnv?: (task: { id: number; workspace: string; repo?: string; worktree: string }) => Record<string, string>;
  /** A task's run ended (PR ready, stuck, limit wait, merged, stopped): drop what was minted for it. A resumed run mints again. */
  onTaskEnd?: (task: number) => void;
  /** The account each worker CLI is signed in to now (its email). Limit rows carry it; rows on another account are dropped. */
  accountOf?: (provider: WorkerProvider) => string | undefined;
  /** Extra plan-limit readers (the adapters' own are always included). */
  limitReaders?: LimitReader[];
  /** Timer hooks for waking the queue at a limit reset. Tests pass a no-op. */
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void } | void;
  /** Time limit for one "Allow once" command. Default 5 minutes. */
  allowTimeoutMs?: number;
  /** This Mac's machine id. It namespaces the checkpoint refs (`refs/oasis/<machine>/<workspace>/...`). Default `local`. */
  machine?: string;
}

const ALLOW_TIMEOUT_MS = 300_000;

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
  /** `resets_at` of the run's latest `provider_error`, when the vendor named one. */
  resetAt?: string;
  /** A `task.revert` is changing the worktree: no run may start. */
  reverting?: boolean;
  /** A run was asked for during the revert: it starts when the revert ends, with these messages. */
  afterRevert?: string[];
  /** After a restart: the vendor session of the last run, to resume it (see `load`). */
  resumeSession?: string;
  permission?: PermissionMode;
}

const PROVIDER_LABEL: Record<WorkerProvider, string> = { "claude-code": "Claude Code", codex: "Codex", antigravity: "Antigravity", kimi: "Kimi" };

export class WorkerManager {
  private readonly rts = new Map<number, Rt>();
  private readonly queue: number[] = [];
  /** `task:call` to the hash of the command on the approval card. */
  private readonly drives = new Set<Promise<void>>();
  private readonly limitBook: LimitBook;
  private readonly clock: Clock;
  private readonly run: ProcessRunner;

  constructor(private readonly deps: ManagerDeps) {
    this.clock = deps.clock ?? systemClock;
    this.run = deps.run ?? spawnRunner;
    const readers: LimitReader[] = [
      ...(Object.values(deps.adapters).filter(Boolean) as WorkerRunAdapter[]).map((a) => ({ provider: a.provider, read: () => a.readLimits() })),
      ...(deps.limitReaders ?? []),
    ];
    this.limitBook = new LimitBook(deps.store, readers, (l: PlanLimit) =>
      deps.bus.emit("state", { entity: "plan_limit", id: limitId(l), value: l }), {
        of: deps.accountOf,
        forget: (id) => deps.bus.emit("state", { entity: "plan_limit", id, value: null }),
      },
    );
    // A merged task's checkpoints are no use any more.
    deps.bus.on("state", (f) => {
      const t = f.entity === "task" ? (f.value as Task | null) : null;
      if (t?.status.kind === "merged") void this.pruneCheckpoints(t.id);
      // The run ended: its `oasis run` token and service profiles go. A resumed run gets a fresh token at launch.
      if (t && RUN_ENDED.includes(t.status.kind)) deps.onTaskEnd?.(t.id);
    });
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

  /** Plan windows read outside a worker run: the vendor lead's stream, on the CLI's own account. */
  noteLimits(limits: PlanLimit[]): void {
    this.limitBook.put(limits);
  }

  /** A CLI is signed in to `account` now: its windows from any other account leave the table. */
  forgetOtherAccounts(provider: WorkerProvider, account: string): void {
    this.limitBook.forgetOtherAccounts(provider, account);
  }

  /** The stored plan limits. */
  limits(): PlanLimit[] {
    return this.limitBook.all();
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
      id: i.task, workspace: i.workspace, repoId: repo?.id, title: i.title, brief: [oasisNote({ playbook: i.playbook ?? "feature" }), i.brief, WORKER_RULES, this.decisionsBlock(i.workspace)].filter(Boolean).join("\n\n"),
      criteria: i.criteria ?? [], provider, started: false, active: false, failures: 0, retrying: false,
      sessions: 1, summary: "", notes: [], ...(model ? { model } : {}), ...(i.branch ? { wantBranch: i.branch } : {}),
      ...(i.check?.trim() ? { check: i.check.trim() } : {}), ...(i.permission ? { permission: i.permission } : {}),
    };
    this.rts.set(rt.id, rt);
    const task: Task = {
      id: i.task, workspace: i.workspace, ...(repo ? { repo: repo.id } : {}), title: i.title, branch: "",
      check_command: rt.check ?? repo?.check ?? "", status: { kind: "queued" }, turn: 0,
      criteria: rt.criteria.map((text) => ({ text, done: false })), provider, playbook: i.playbook ?? "feature", ...(model ? { model } : {}),
      ...(i.permission ? { permission: i.permission } : {}),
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
      } else if (t.status.kind === "waitingLimit") {
        this.armResume(t.id, t.status.resume_at);
      }
    }
    this.pump();
  }

  /** Start queued tasks while slots and plan headroom allow. */
  pump(): void {
    const running = [...this.rts.values()].filter((r) => r.active).length;
    const now = this.clock.now();
    const limits = this.limitBook.all();
    const queued = this.queue.filter((id) => !this.rt(id).reverting).map((id) => ({ task: id, provider: this.rt(id).provider }));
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
    if (rt?.active) await this.adapter(rt.provider).stop(task);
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
    // Running, or parked until a usage limit resets: the message waits for the next run.
    if (rt.active || this.deps.store.get<Task>("tasks", String(task))?.status.kind === "waitingLimit") {
      rt.notes.push(message);
      return;
    }
    rt.failures = 0;
    this.launchDrive(rt, message);
  }

  /** The user's "Retry" on a stuck task. Goes back in line like a new task. */
  retry(task: number, note?: string, model?: string, permission?: PermissionMode): void {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt) throw new Error(`unknown task ${task}`);
    if (permission !== undefined) this.setPermission(rt, permission);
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

  /** Change who answers the task's permission requests from its next run on, and show it on the Task. */
  private setPermission(rt: Rt, mode: PermissionMode): void {
    rt.permission = mode;
    this.deps.adapters[rt.provider]?.setPermission?.(rt.id, mode);
    this.deps.store.transaction((tx) => {
      const t = tx.get<Task>("tasks", String(rt.id));
      if (!t) return;
      const next: Task = { ...t, permission: mode };
      tx.upsert("tasks", String(rt.id), next, t.workspace);
      this.emitTask(tx, next);
    });
  }

  /** Change the model of a task's next run and show it on the Task. */
  private setModel(rt: Rt, model: string | undefined): void {
    if (model) rt.model = model;
    else delete rt.model;
    this.adapter(rt.provider).setModel?.(rt.id, model);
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
      await this.adapter(rt.provider).stop(task);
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
   * Runs exactly the string the approval card showed, as logged in its `approval_needed` event.
   * Environment is the allowlist only. A timeout kills the whole process group.
   */
  async runAllowed(task: number, command: string, call?: string): Promise<{ code: number | null; output: string }> {
    if (call !== undefined) {
      // Valid while the task still waits on it and it is the task's latest blocked command. From the log, so a
      // daemon restart keeps the card working; an answered or replaced card is refused.
      const t = this.deps.store.get<Task>("tasks", String(task));
      const latest = this.deps.store.readEvents(`worker:${task}`).filter((e) => e.type === "approval_needed").at(-1) as { call: string; command: string } | undefined;
      if (t?.status.kind !== "waiting" || latest?.call !== call) throw new Error(`approval ${call} on task ${task} is no longer valid; ask the worker to try again`);
      if (latest.command !== command) throw new Error(`the command of approval ${call} changed since the card was shown; refusing to run it`);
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

  // ---- Runtime requests, steering, interrupt (live runtimes only) ----

  /** The adapter of a running task, if it has `feature`. */
  private live<K extends "respond" | "steer" | "interrupt">(task: number, feature: K): { rt: Rt; adapter: WorkerRunAdapter & Required<Pick<WorkerRunAdapter, K>> } {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt) throw new Error(`unknown task ${task}`);
    const adapter = this.deps.adapters[rt.provider];
    if (!adapter?.[feature]) throw new Error(`${PROVIDER_LABEL[rt.provider]} on this Mac cannot ${feature === "respond" ? "take approvals" : feature} (see worker_capabilities)`);
    return { rt, adapter: adapter as WorkerRunAdapter & Required<Pick<WorkerRunAdapter, K>> };
  }

  /** The runtime request the task waits on now. */
  pendingRequest(task: number, request: string): TaskRequest {
    const t = this.deps.store.get<Task>("tasks", String(task));
    if (!t?.request || t.request.id !== request) throw new Error(`task ${task} is not waiting on request ${request}`);
    return t.request;
  }

  /** `task.approve`: the vendor runs what it asked for; the turn goes on. */
  async approve(task: number, request: string, scope: ApprovalScope = "once"): Promise<void> {
    const req = this.pendingRequest(task, request);
    if (!req.scopes.includes(scope)) throw new Error(`request ${request} cannot be allowed for scope "${scope}" (offers ${req.scopes.join(", ")})`);
    const { adapter } = this.live(task, "respond");
    await adapter.respond(task, request, { decision: "approve", scope });
    this.log(task, { type: "approval_answer", request, decision: "approve", scope, source: "user" }, (tx) => this.statusIn(tx, task, { kind: "running", phase: "build" }));
  }

  /** `task.deny`: the vendor gets a refusal (with the note) and the turn goes on. */
  async deny(task: number, request: string, note?: string): Promise<void> {
    this.pendingRequest(task, request);
    const { adapter } = this.live(task, "respond");
    const n = note?.trim();
    await adapter.respond(task, request, { decision: "deny", ...(n ? { note: n } : {}) });
    this.log(task, { type: "approval_answer", request, decision: "deny", ...(n ? { note: n } : {}), source: "user" }, (tx) => this.statusIn(tx, task, { kind: "running", phase: "build" }));
  }

  /**
   * `task.steer`: a message into the running turn. With no turn running it is a note: the next run starts with it.
   * Returns whether it went into a live turn.
   */
  async steer(task: number, text: string): Promise<boolean> {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt) throw new Error(`unknown task ${task}`);
    const adapter = this.deps.adapters[rt.provider];
    if (rt.active && adapter?.steer && adapter.capabilities().steer) {
      try {
        await adapter.steer(task, text);
        this.log(task, { type: "message", role: "user", text, steer: true });
        return true;
      } catch {
        // The turn ended meanwhile: fall through to a note.
      }
    }
    this.log(task, { type: "message", role: "user", text });
    this.resume(task, text);
    return false;
  }

  /** `task.interrupt`: end the running turn. The task is `stopped`; the vendor session stays, so a note continues it. */
  async interrupt(task: number, source?: string): Promise<void> {
    const { rt, adapter } = this.live(task, "interrupt");
    if (!rt.active) throw new Error(`task ${task} is not running`);
    await adapter.interrupt(task); // throws when the task's own runtime cannot: nothing is logged then
    this.log(task, { type: "interrupted", ...(source ? { source } : {}) }, (tx) => this.statusIn(tx, task, { kind: "stopped" }));
  }

  private clearRequest(task: number): void {
    this.deps.store.transaction((tx) => {
      const t = tx.get<Task>("tasks", String(task));
      if (!t?.request) return;
      const { request: _r, ...rest } = t;
      const next: Task = t.status.kind === "waiting" && t.status.command === t.request.title ? { ...rest, status: { kind: "running", phase: "build" } } : rest;
      tx.upsert("tasks", String(task), next, t.workspace);
      this.emitTask(tx, next);
    });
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

  // ---- Checkpoints ----

  /** The ref namespace of a task's workspace on this Mac. */
  private scopeOf(workspace: string): string {
    return checkpointScope(this.deps.machine ?? "local", workspace);
  }

  /** After a run: keep the worktree's state on `refs/oasis/<machine>/<workspace>/task-<N>/run-<M>` and log it. Best effort. */
  private async checkpoint(rt: Rt): Promise<void> {
    if (!rt.worktree) return;
    try {
      const cp = await recordCheckpoint(rt.worktree, rt.id, this.scopeOf(rt.workspace));
      const session = this.adapter(rt.provider).sessionId(rt.id);
      this.log(rt.id, { type: "checkpoint", run: cp.run, ref: cp.ref, commit: cp.commit, parent: cp.parent, ...(session ? { session } : {}) });
    } catch {
      // a worktree git cannot read (removed by hand): no checkpoint, the run still settles
    }
  }

  /** The repo checkout the task's refs live in (its worktrees share it). */
  private repoPathOf(rt: Rt): string | undefined {
    const ws = this.deps.store.get<Workspace>("workspaces", rt.workspace);
    return ws ? this.repoOf(ws, rt.repoId)?.path : undefined;
  }

  /** Deletes a task's checkpoint and before-revert refs (the task merged). Best effort. */
  async pruneCheckpoints(task: number): Promise<void> {
    const rt = this.rts.get(task) ?? this.load(task);
    const cwd = rt ? this.repoPathOf(rt) : undefined;
    if (!rt || !cwd) return;
    await pruneTask(cwd, task, this.scopeOf(rt.workspace)).catch(() => undefined);
  }

  /** A workspace was deleted: drop all its checkpoint refs from its repos. Best effort. */
  async forget(workspace: Workspace): Promise<void> {
    for (const repo of workspace.repos) await pruneRefs(repo.path, scopePrefix(this.scopeOf(workspace.id))).catch(() => undefined);
  }

  /** What one run changed (`task.run_diff`). */
  async runDiff(task: number, run: number): Promise<RunDiff> {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt?.worktree) throw new Error(`task ${task} has no worktree`);
    const base = rt.base ?? this.repoOf(this.workspace(rt.workspace), rt.repoId)?.default_branch ?? "main";
    return runDiff(rt.worktree, task, run, base, this.scopeOf(rt.workspace));
  }

  /**
   * `task.revert`: the worktree goes back to the checkpoint after `run`. Refused while the worker runs or the task
   * waits to run. No run starts until the revert has ended. The next run is told; the state from before is kept on
   * a `before-revert-<M>-<time>` ref.
   */
  async revert(task: number, run: number, source?: string): Promise<{ run: number; saved: string }> {
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt?.worktree) throw new Error(`task ${task} has no worktree`);
    const kind = this.deps.store.get<Task>("tasks", String(task))?.status.kind;
    if (rt.active || rt.reverting || kind === "running" || kind === "retrying" || kind === "queued" || this.queue.includes(task)) {
      throw new Error(`task ${task} is running or about to run; stop it before reverting`);
    }
    rt.reverting = true;
    try {
      const r = await revertToCheckpoint(rt.worktree, task, run, this.scopeOf(rt.workspace));
      this.log(task, { type: "reverted", run, ref: r.checkpoint.ref, saved: r.saved, ...(source ? { source } : {}) });
      rt.notes.push(revertNote(run));
      return { run, saved: r.saved };
    } finally {
      rt.reverting = false;
      const later = rt.afterRevert;
      delete rt.afterRevert;
      if (later) this.launchDrive(rt, later.join("\n\n") || undefined);
      else this.pump();
    }
  }

  // ---- Usage limits ----

  /**
   * When a task stopped by a usage limit may run again: the reset the vendor named, else the earliest reset of a
   * full window (99% or more) of the worker CLI's rows in the LimitBook, else 15 minutes from now. A window that is
   * not full never sets the time: its reset says nothing about when the limit that stopped the run lifts.
   */
  private resumeAt(rt: Rt): string {
    const now = this.clock.now();
    if (rt.resetAt && Date.parse(rt.resetAt) > now.getTime()) return new Date(rt.resetAt).toISOString();
    let soonest: number | undefined;
    for (const l of this.limitBook.all()) {
      if (l.provider !== rt.provider) continue;
      for (const w of l.windows) {
        const t = Date.parse(w.resets_at);
        if (w.used >= FULL_WINDOW && t > now.getTime() && (soonest === undefined || t < soonest)) soonest = t;
      }
    }
    return new Date(soonest ?? now.getTime() + DEFAULT_LIMIT_WAIT_MS).toISOString();
  }

  /** At `at`, a task still parked on a limit goes back in line; its worker is told to continue. */
  private armResume(task: number, at: string): void {
    // Timers top out near 24.8 days: fired early, `resumeFromLimit` arms again.
    const ms = Math.min(2_147_483_000, Math.max(1000, Date.parse(at) - this.clock.now().getTime() + 1000));
    const t = (this.deps.setTimer ?? ((fn, d) => setTimeout(fn, d)))(() => this.resumeFromLimit(task), ms);
    t?.unref?.();
  }

  /** The timer of `armResume`. A task the user stopped or retried meanwhile is left alone. Public for tests. */
  resumeFromLimit(task: number): void {
    const st = this.deps.store.get<Task>("tasks", String(task))?.status;
    if (st?.kind !== "waitingLimit") return;
    if (Date.parse(st.resume_at) > this.clock.now().getTime() + 1000) return this.armResume(task, st.resume_at);
    const rt = this.rts.get(task) ?? this.load(task);
    if (!rt) return;
    rt.notes.unshift(LIMIT_RESUME_NOTE);
    this.setStatus(task, { kind: "queued" });
    if (!this.queue.includes(task)) this.queue.push(task);
    void this.refreshLimits(rt.provider).finally(() => this.pump());
  }

  // ---- The run loop ----

  private launchDrive(rt: Rt, message?: string): void {
    // A revert is changing the worktree: the run starts when it ends.
    if (rt.reverting) {
      (rt.afterRevert ??= []).push(...(message ? [message] : []));
      return;
    }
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
    const adapter = (): WorkerRunAdapter => this.adapter(rt.provider);
    let message = first;
    let fresh = true;
    for (;;) {
      if (!rt.started) await this.begin(rt, message);
      else {
        // After a daemon restart the adapter has forgotten the vendor session: give it back.
        if (rt.resumeSession && rt.worktree) {
          adapter().restore?.(this.specOf(rt, ""), rt.resumeSession);
          delete rt.resumeSession;
        }
        this.noteRun(rt);
        // A new run of a session that had stopped (a note, an answer, a lead resume): the app shows it as a restart.
        if (fresh) this.log(rt.id, { type: "phase", phase: "build", summary: "Worker resumed", provider: rt.provider });
        await adapter().send(rt.id, [message, ...rt.notes.splice(0)].filter(Boolean).join("\n\n"));
      }
      fresh = false;
      const outcome = await this.consume(rt);
      await this.checkpoint(rt);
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
    rt.started = true;
    await this.adapter(rt.provider).start(this.specOf(rt, [rt.brief, ...(message ? [message] : []), ...rt.notes.splice(0)].join("\n\n")));
  }

  /** What the adapter needs to start, or after a restart to pick up, the task's worker. */
  private specOf(rt: Rt, brief: string): WorkerStartSpec {
    const settings = this.deps.store.get<Settings>("settings", SETTINGS_ID);
    return {
      task: rt.id,
      cwd: rt.worktree as string,
      brief,
      env: {
        ...(this.deps.env?.(rt.provider) ?? {}),
        ...(this.deps.taskEnv?.({ id: rt.id, workspace: rt.workspace, ...(rt.repoId ? { repo: rt.repoId } : {}), worktree: rt.worktree as string }) ?? {}),
      },
      ...(rt.model ? { model: rt.model } : {}),
      ...(settings?.context_limit ? { contextLimit: settings.context_limit } : {}),
      permission: rt.permission ?? "auto",
      ...(settings?.worker_efforts?.[rt.provider] ? { effort: settings.worker_efforts[rt.provider] } : {}),
    };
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
      const next: Task = { ...t, turn: t.turn + 1, status: [...RESTART_KINDS, ...(rt.started ? ["queued"] : [])].includes(t.status.kind) ? { kind: "running", phase: "build" } : t.status };
      tx.upsert("tasks", String(rt.id), next, t.workspace);
      this.emitTask(tx, next);
    });
  }

  private async consume(rt: Rt): Promise<RunOutcome> {
    const adapter = this.adapter(rt.provider);
    for await (const ev of adapter.events(rt.id)) this.record(rt, ev);
    const o = await adapter.result(rt.id);
    this.clearRequest(rt.id); // a request the run ended under can no longer be answered
    return o;
  }

  /** One worker event into the log, and the task's phase when the stream shows it. */
  private record(rt: Rt, ev: WorkerEvent): void {
    this.log(rt.id, ev);
    if (ev.type === "approval_request") {
      const request: TaskRequest = {
        id: ev.request, kind: ev.kind, title: ev.title, ...(ev.reason ? { reason: ev.reason } : {}),
        scopes: ev.scopes, asked_at: this.clock.now().toISOString(),
      };
      this.deps.store.transaction((tx) => {
        const t = tx.get<Task>("tasks", String(rt.id));
        if (!t) return;
        const next: Task = { ...t, status: { kind: "waiting", command: ev.title }, request };
        tx.upsert("tasks", String(rt.id), next, t.workspace);
        this.emitTask(tx, next);
      });
    }
    if (ev.type === "provider_error" && ev.resets_at) rt.resetAt = ev.resets_at;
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
        // Park until the limit resets, then go back in line with a note to continue.
        rt.started = true; // the vendor session survives: the next run resumes it
        await this.refreshLimits(rt.provider);
        const at = this.resumeAt(rt);
        delete rt.resetAt;
        this.setStatus(rt.id, { kind: "waitingLimit", resume_at: at });
        this.armResume(rt.id, at);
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
    // A runtime request lives only while the task waits on it.
    const { request: _req, ...rest } = t;
    const next: Task = status.kind === "waiting" ? { ...t, status } : { ...rest, status };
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

  private adapter(provider: WorkerProvider): WorkerRunAdapter {
    const a = this.deps.adapters[provider];
    if (!a) throw new Error(isActiveProvider(provider) ? `${PROVIDER_LABEL[provider]} is not installed on this Mac` : `${PROVIDER_LABEL[provider]} is turned off in Oasis for now`);
    return a;
  }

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
      criteria: t.criteria.map((c) => c.text), provider: t.provider, ...(t.model ? { model: t.model } : {}), ...(t.permission ? { permission: t.permission } : {}), started: false, active: false, failures: 0,
      retrying: false, sessions: 1, summary: "", notes: [], ...(prs ? { pr: prs.id } : {}),
      ...(t.check_command && t.check_command !== repo?.check ? { check: t.check_command } : {}),
      ...(ws && t.branch ? { worktree: `${ws.folder}/.worktrees/task-${id}`, branch: t.branch, base: repo?.default_branch } : {}),
    };
    this.rts.set(id, rt);
    this.restoreFromLog(rt, t, events);
    return rt;
  }

  /**
   * From the worker log after a restart: a revert note the next run has not yet had (a `reverted` event with no
   * `checkpoint` after it), and for a task parked on a usage limit the vendor session of its last run, so the next
   * run resumes it instead of starting a new one (only adapters with `restore`; the session is from the log since the
   * last handoff). Other tasks start fresh.
   */
  private restoreFromLog(rt: Rt, t: Task, events: ReturnType<Store["readEvents"]>): void {
    let reverted: number | undefined;
    for (const e of events) {
      if (e.type === "reverted") reverted = (e as unknown as { run: number }).run;
      else if (e.type === "checkpoint") reverted = undefined;
    }
    if (reverted !== undefined) rt.notes.push(revertNote(reverted));
    if (t.status.kind !== "waitingLimit" || !this.deps.adapters[rt.provider]?.restore) return;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i] as unknown as { type: string; session?: string; summary?: string };
      if (e.type === "phase" && /^Session \d+/.test(e.summary ?? "")) return;
      if (e.type === "checkpoint" && e.session) {
        rt.started = true;
        rt.resumeSession = e.session;
        return;
      }
    }
  }
}

const revertNote = (run: number): string =>
  `The user put this worktree back to how it was after run ${run}. Later changes are gone from the files; check the current state before you go on.`;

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
