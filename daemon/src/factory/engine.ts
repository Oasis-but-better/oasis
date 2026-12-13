// Oasis AFK Sandcastle Factory engine: 4-phase loop (Plan -> Parallel Implement + Review -> PR & Auto-Merge).
// Uses the absorbed Sandcastle runtime (seatbelt/docker/no-sandbox + isolated git worktrees) and Oasis GitHub/postMerge.

import { z } from "zod";
import type {
  FactoryLoopState, FactoryPhase, FactoryRun, FactorySandbox, MergeMethod, Repo, Settings, Workspace,
} from "../contract/index.ts";
import { systemClock, type Bus, type BusTopics, type Clock } from "../core/index.ts";
import type { GitHub } from "../github/gh.ts";
import { defaultBranch, git, hasRemote } from "../github/git.ts";
import { postMergeCleanup } from "../github/postMerge.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import * as sandcastle from "../sandcastle/index.ts";
import { docker } from "../sandcastle/sandboxes/docker.ts";
import { noSandbox } from "../sandcastle/sandboxes/no-sandbox.ts";
import { seatbelt } from "../sandcastle/sandboxes/seatbelt.ts";
import type { SandboxProvider } from "../sandcastle/SandboxProvider.ts";
import type { Store } from "../store/index.ts";
import { buildImplementPrompt, buildPlanPrompt, buildReviewPrompt, type FactoryIssue } from "./prompts.ts";

export const PLAN_SCHEMA = z.object({
  issues: z.array(z.object({ id: z.string(), title: z.string(), branch: z.string() })),
});

export type PlannedIssue = z.infer<typeof PLAN_SCHEMA>["issues"][number];

export interface FactoryStartOptions {
  workspace: string;
  repo: string;
  sandbox?: FactorySandbox;
  max_concurrency?: number;
  max_iterations?: number;
  auto_merge?: boolean;
  model?: string;
}

export interface SandcastleExecutor {
  plan(opts: { cwd: string; sandbox: FactorySandbox; model: string; prompt: string; signal: AbortSignal }): Promise<PlannedIssue[]>;
  executeAndReview(opts: {
    cwd: string;
    branch: string;
    baseBranch: string;
    sandbox: FactorySandbox;
    model: string;
    implementPrompt: string;
    reviewPrompt: string;
    signal: AbortSignal;
    onPhase: (phase: FactoryPhase, log?: string) => void;
  }): Promise<{ ahead: boolean; lastLog?: string }>;
}

function resolveSandbox(kind: FactorySandbox): SandboxProvider {
  switch (kind) {
    case "seatbelt":
      return seatbelt();
    case "docker":
      return docker();
    case "no-sandbox":
      return noSandbox();
  }
}

async function isAheadOf(cwd: string, base: string, branch: string): Promise<boolean> {
  try {
    const count = await git(cwd, "rev-list", "--count", `${base}..${branch}`);
    return Number(count.trim()) > 0;
  } catch {
    return false;
  }
}

export function createSandcastleExecutor(): SandcastleExecutor {
  return {
    async plan({ cwd, sandbox, model, prompt }) {
      const res = await sandcastle.run({
        cwd,
        sandbox: resolveSandbox(sandbox),
        maxIterations: 1,
        agent: sandcastle.claudeCode(model),
        prompt,
        output: sandcastle.Output.object({ tag: "plan", schema: PLAN_SCHEMA }),
      });
      return res.output.issues;
    },

    async executeAndReview({ cwd, branch, baseBranch, sandbox, model, implementPrompt, reviewPrompt, signal, onPhase }) {
      const agent = sandcastle.claudeCode(model);
      const sb = await sandcastle.createSandbox({
        cwd,
        sandbox: resolveSandbox(sandbox),
        branch,
        baseBranch,
      });
      try {
        onPhase("implementing");
        await sb.run({ agent, prompt: implementPrompt, maxIterations: 25 });
        const ahead = await isAheadOf(cwd, baseBranch, branch);
        if (ahead && !signal.aborted) {
          onPhase("reviewing");
          await sb.run({ agent, prompt: reviewPrompt, maxIterations: 3 });
        }
        return { ahead: await isAheadOf(cwd, baseBranch, branch) };
      } finally {
        await sb.close().catch(() => undefined);
      }
    },
  };
}

export interface FactoryRunnerDeps {
  store: Store;
  bus: Bus<BusTopics>;
  gh: GitHub;
  clock?: Clock;
  executor?: SandcastleExecutor;
  listIssues?: (repoId: string, cwd: string) => Promise<FactoryIssue[]>;
  openPr?: (opts: { repoId: string; cwd: string; branch: string; baseBranch: string; issue: FactoryIssue }) => Promise<{ number: number; url: string }>;
  onPostMerge?: (report: ReturnType<typeof postMergeCleanup> extends Promise<infer R> ? R : never) => void;
  isSkillsRepo?: (repo: Repo) => boolean;
  skillsSync?: () => Promise<{ ok: boolean; error?: string }>;
  log?: (line: string) => void;
}

async function defaultListIssues(repoId: string, cwd: string): Promise<FactoryIssue[]> {
  const { execRunner } = await import("../github/exec.ts");
  const runGh = execRunner("gh");
  const r = await runGh(
    ["issue", "list", "-R", repoId, "--state", "open", "--limit", "30", "--json", "number,title,body,labels"],
    { cwd, timeoutMs: 30_000 },
  );
  const raw = JSON.parse(r.stdout || "[]") as { number: number; title: string; body?: string; labels?: { name?: string }[] }[];
  return raw.map((i) => ({
    number: i.number,
    title: i.title,
    ...(i.body ? { body: i.body } : {}),
    labels: (i.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
  }));
}

async function defaultOpenPr(opts: { repoId: string; cwd: string; branch: string; baseBranch: string; issue: FactoryIssue }): Promise<{ number: number; url: string }> {
  const { execRunner } = await import("../github/exec.ts");
  const runGh = execRunner("gh");
  await git(opts.cwd, "push", "-u", "origin", opts.branch);
  // Reuse existing open PR if the branch already has one.
  const existing = await runGh(
    ["pr", "list", "-R", opts.repoId, "--head", opts.branch, "--state", "open", "--json", "number,url"],
    { cwd: opts.cwd, timeoutMs: 20_000 },
  );
  const found = JSON.parse(existing.stdout || "[]") as { number: number; url: string }[];
  if (found[0]) return found[0];

  const body = `Closes #${opts.issue.number}\n\nAutomated implementation and review via Oasis Factory.\n<!-- oasis-agent -->`;
  const created = await runGh(
    ["pr", "create", "-R", opts.repoId, "--base", opts.baseBranch, "--head", opts.branch, "--title", `${opts.issue.title} (#${opts.issue.number})`, "--body", body],
    { cwd: opts.cwd, timeoutMs: 30_000 },
  );
  const url = created.stdout.trim().split("\n").at(-1) ?? "";
  const numMatch = /\/pull\/(\d+)/.exec(url);
  if (numMatch) return { number: Number(numMatch[1]), url };
  const list = await runGh(
    ["pr", "list", "-R", opts.repoId, "--head", opts.branch, "--json", "number,url"],
    { cwd: opts.cwd, timeoutMs: 20_000 },
  );
  const item = (JSON.parse(list.stdout || "[]") as { number: number; url: string }[])[0];
  if (!item) throw new Error(`Created PR for ${opts.branch} but could not read its number`);
  return item;
}

export class FactoryRunner {
  private readonly clock: Clock;
  private readonly executor: SandcastleExecutor;
  private readonly loops = new Map<string, { state: FactoryLoopState; abort: AbortController; promise: Promise<void> }>();

  constructor(private readonly deps: FactoryRunnerDeps) {
    this.clock = deps.clock ?? systemClock;
    this.executor = deps.executor ?? createSandcastleExecutor();
  }

  listStates(): FactoryLoopState[] {
    return [...this.loops.values()].map((l) => l.state);
  }

  listRuns(): FactoryRun[] {
    return this.deps.store.list<FactoryRun>("factory_runs");
  }

  private findRepo(workspaceId: string, repoId: string): { ws: Workspace; repo: Repo } {
    const ws = this.deps.store.get<Workspace>("workspaces", workspaceId);
    if (!ws) throw new Error(`unknown workspace: ${workspaceId}`);
    const repos = this.deps.store.list<Repo>("repos", ws.id);
    const repo = (repos.length > 0 ? repos : ws.repos).find((r) => r.id === repoId);
    if (!repo) throw new Error(`unknown repo in ${workspaceId}: ${repoId}`);
    return { ws, repo };
  }

  private emitState(state: FactoryLoopState): void {
    state.updated_at = this.clock.now().toISOString();
    this.deps.bus.emit("state", { entity: "factory_state", id: state.id, value: state });
  }

  private saveRun(run: FactoryRun): void {
    run.updated_at = this.clock.now().toISOString();
    this.deps.store.upsert("factory_runs", run.id, run, run.workspace);
    this.deps.bus.emit("state", { entity: "factory_run", id: run.id, value: run });
  }

  startLoop(opts: FactoryStartOptions): FactoryLoopState {
    const key = `${opts.workspace}|${opts.repo}`;
    const existing = this.loops.get(key);
    if (existing?.state.running) return existing.state;

    const { repo } = this.findRepo(opts.workspace, opts.repo);
    const sandbox: FactorySandbox = opts.sandbox ?? "seatbelt";
    const maxConcurrency = Math.max(1, Math.min(8, opts.max_concurrency ?? 2));
    const maxIterations = Math.max(1, Math.min(50, opts.max_iterations ?? 5));
    const autoMerge = opts.auto_merge ?? true;
    const model = opts.model ?? "opus";

    const state: FactoryLoopState = {
      id: key,
      workspace: opts.workspace,
      repo: opts.repo,
      running: true,
      sandbox,
      max_concurrency: maxConcurrency,
      auto_merge: autoMerge,
      iteration: 0,
      phase: "planning",
      updated_at: this.clock.now().toISOString(),
    };
    const abort = new AbortController();
    const promise = this.runLoop(state, repo, { maxIterations, model }, abort.signal)
      .catch((e) => {
        state.last_error = e instanceof Error ? e.message : String(e);
        this.deps.log?.(`factory loop ${key} failed: ${state.last_error}`);
      })
      .finally(() => {
        state.running = false;
        state.phase = "idle";
        this.emitState(state);
      });

    this.loops.set(key, { state, abort, promise });
    this.emitState(state);
    return state;
  }

  stopLoop(workspace: string, repo: string): FactoryLoopState | undefined {
    const key = `${workspace}|${repo}`;
    const entry = this.loops.get(key);
    if (!entry) return undefined;
    entry.abort.abort();
    entry.state.running = false;
    entry.state.phase = "idle";
    this.emitState(entry.state);
    return entry.state;
  }

  async waitLoop(workspace: string, repo: string): Promise<void> {
    await this.loops.get(`${workspace}|${repo}`)?.promise;
  }

  private async runLoop(
    state: FactoryLoopState,
    repo: Repo,
    cfg: { maxIterations: number; model: string },
    signal: AbortSignal,
  ): Promise<void> {
    const listIssues = this.deps.listIssues ?? defaultListIssues;
    for (let iter = 1; iter <= cfg.maxIterations && !signal.aborted; iter++) {
      state.iteration = iter;
      state.phase = "planning";
      state.last_error = undefined;
      this.emitState(state);

      const issues = await listIssues(repo.id, repo.path);
      if (issues.length === 0 || signal.aborted) break;

      const planned = await this.executor.plan({
        cwd: repo.path,
        sandbox: state.sandbox,
        model: cfg.model,
        prompt: buildPlanPrompt(issues, repo.id),
        signal,
      });
      if (planned.length === 0 || signal.aborted) break;

      state.phase = "executing";
      this.emitState(state);

      const issueByNum = new Map(issues.map((i) => [String(i.number), i]));
      const queue = [...planned];
      const completedRuns: FactoryRun[] = [];
      const worker = async () => {
        while (!signal.aborted) {
          const item = queue.shift();
          if (!item) return;
          const issue = issueByNum.get(item.id) ?? { number: Number(item.id) || 0, title: item.title };
          const run = await this.executeIssue(state, repo, issue, item.branch, cfg.model, signal);
          if (run.phase === "pr_open") completedRuns.push(run);
        }
      };
      await Promise.allSettled(
        Array.from({ length: Math.min(state.max_concurrency, planned.length) }, () => worker()),
      );

      if (state.auto_merge && completedRuns.length > 0 && !signal.aborted) {
        state.phase = "merging";
        this.emitState(state);
        for (const run of completedRuns) {
          if (signal.aborted) break;
          await this.mergeRun(run.id).catch((e) => {
            run.phase = "failed";
            run.error = e instanceof Error ? e.message : String(e);
            this.saveRun(run);
          });
        }
      }
      if (completedRuns.length === 0) break;
    }
  }

  private async executeIssue(
    state: FactoryLoopState,
    repo: Repo,
    issue: FactoryIssue,
    branch: string,
    model: string,
    signal: AbortSignal,
  ): Promise<FactoryRun> {
    const id = `${state.workspace}|${state.repo}|${issue.number}`;
    const prev = this.deps.store.get<FactoryRun>("factory_runs", id);
    const baseBranch = repo.default_branch || (await defaultBranch(repo.path));
    const run: FactoryRun = {
      id,
      workspace: state.workspace,
      repo: state.repo,
      issue_number: issue.number,
      issue_title: issue.title,
      branch,
      phase: "implementing",
      sandbox: state.sandbox,
      iterations: (prev?.iterations ?? 0) + 1,
      started_at: prev?.started_at ?? this.clock.now().toISOString(),
      updated_at: this.clock.now().toISOString(),
    };
    this.saveRun(run);

    try {
      const res = await this.executor.executeAndReview({
        cwd: repo.path,
        branch,
        baseBranch,
        sandbox: state.sandbox,
        model,
        implementPrompt: buildImplementPrompt(issue, branch, repo.check),
        reviewPrompt: buildReviewPrompt(issue, branch, baseBranch, repo.check),
        signal,
        onPhase: (phase, log) => {
          run.phase = phase;
          if (log) run.last_log = log;
          this.saveRun(run);
        },
      });
      if (res.lastLog) run.last_log = res.lastLog;
      if (!res.ahead) {
        run.phase = "failed";
        run.error = `No commits produced on ${branch}`;
        this.saveRun(run);
        return run;
      }
      const openPr = this.deps.openPr ?? defaultOpenPr;
      const pr = await openPr({ repoId: repo.id, cwd: repo.path, branch, baseBranch, issue });
      run.pr_number = pr.number;
      run.pr_url = pr.url;
      run.phase = "pr_open";
      this.saveRun(run);
      return run;
    } catch (e) {
      run.phase = "failed";
      run.error = e instanceof Error ? e.message : String(e);
      this.saveRun(run);
      return run;
    }
  }

  async retryRun(id: string): Promise<FactoryRun> {
    const existing = this.deps.store.get<FactoryRun>("factory_runs", id);
    if (!existing) throw new Error(`unknown factory run: ${id}`);
    const { repo } = this.findRepo(existing.workspace, existing.repo);
    const listIssues = this.deps.listIssues ?? defaultListIssues;
    const issues = await listIssues(repo.id, repo.path).catch(() => []);
    const issue = issues.find((i) => i.number === existing.issue_number) ?? { number: existing.issue_number, title: existing.issue_title };
    const state: FactoryLoopState = {
      id: `${existing.workspace}|${existing.repo}`,
      workspace: existing.workspace,
      repo: existing.repo,
      running: false,
      sandbox: existing.sandbox,
      max_concurrency: 1,
      auto_merge: false,
      iteration: 1,
      phase: "executing",
      updated_at: this.clock.now().toISOString(),
    };
    return this.executeIssue(state, repo, issue, existing.branch, "opus", new AbortController().signal);
  }

  async mergeRun(id: string): Promise<FactoryRun> {
    const run = this.deps.store.get<FactoryRun>("factory_runs", id);
    if (!run) throw new Error(`unknown factory run: ${id}`);
    if (!run.pr_number) throw new Error(`factory run ${id} has no PR number`);
    const { repo } = this.findRepo(run.workspace, run.repo);

    run.phase = "merging";
    this.saveRun(run);

    const settings = this.deps.store.get<Settings>("settings", SETTINGS_ID);
    const method: MergeMethod = settings?.merge_method ?? (await this.deps.gh.defaultMergeMethod(repo.id));
    await this.deps.gh.mergePr(repo.id, run.pr_number, method);
    if (settings?.delete_branch !== false && (await hasRemote(repo.path))) {
      await this.deps.gh.deleteBranch(repo.id, run.branch).catch(() => undefined);
    }

    const detail = await this.deps.gh.prDetail(repo.id, run.pr_number).catch(() => undefined);
    const report = await postMergeCleanup({
      repo,
      prNumber: run.pr_number,
      branch: run.branch,
      ...(detail?.headSha ? { headSha: detail.headSha } : {}),
      ...(this.deps.isSkillsRepo?.(repo) ? { isSkillsRepo: true } : {}),
      ...(this.deps.skillsSync ? { skillsSync: this.deps.skillsSync } : {}),
    }).catch(() => undefined);

    if (report) {
      this.deps.onPostMerge?.(report);
      this.deps.bus.emit("state", { entity: "post_merge", id: report.id, value: report });
    }

    run.phase = "done";
    run.error = undefined;
    this.saveRun(run);
    return run;
  }

  close(): void {
    for (const l of this.loops.values()) l.abort.abort();
  }
}
