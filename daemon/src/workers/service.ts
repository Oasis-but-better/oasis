// Stream E's side of the seam with the lead tools (`../tools/workerService.ts`): the `WorkerService`
// over the `WorkerManager`. Every call takes the workspace first and never touches another workspace's task.

import type { Plan, PullRequest, Task, WorkerEvent, WorkerProvider } from "../contract/index.ts";
import type { Store } from "../store/index.ts";
import type { ServiceResult, WorkerService } from "../tools/workerService.ts";
import type { WorkerManager } from "./manager.ts";
import { checkModel } from "./model.ts";
import { truncate } from "./util.ts";

const fail = (text: string): ServiceResult => ({ ok: false, text });
const done = (text: string): ServiceResult => ({ ok: true, text });

function statusText(t: Task): string {
  const s = t.status;
  switch (s.kind) {
    case "running": return `running (${s.phase})`;
    case "retrying": return `retrying (attempt ${s.attempt})`;
    case "stuck": return `stuck: ${s.reason}`;
    case "waiting": return `waiting for approval: ${s.command}`;
    case "prReady": case "changesRequested": case "merged": return `${s.kind} (PR ${s.pr})`;
    default: return s.kind;
  }
}

export function createWorkerService(deps: { manager: WorkerManager; store: Store }): WorkerService {
  const { manager, store } = deps;

  const own = (workspace: string, task: number): Task | undefined => {
    const t = store.get<Task>("tasks", String(task));
    return t && t.workspace === workspace ? t : undefined;
  };
  const guard = async (fn: () => Promise<ServiceResult> | ServiceResult): Promise<ServiceResult> => {
    try {
      return await fn();
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  };

  return {
    start: (workspace, a) =>
      guard(() => {
        const ws = store.get<{ id: string; worker_provider: WorkerProvider; repos: { id: string }[] }>("workspaces", workspace);
        if (!ws) return fail(`unknown workspace: ${workspace}`);
        if (!ws.repos.some((r) => r.id === a.repo)) return fail(`unknown repo: ${a.repo}`);
        // The plan the user started last. Versions belong to one plan id: comparing them across plans once handed a
        // new plan's task the brief of an older plan that had reached v2.
        const plan = store.list<Plan>("plans", workspace).filter((p) => p.started)
          .sort((x, y) => (y.started_at ?? "").localeCompare(x.started_at ?? "") || y.version - x.version)[0];
        if (!plan) return fail("no started plan: propose a plan and wait for the user to start it");
        // `a.task` is the task's number in the plan. Task ids are global (one worker session each), so Oasis picks the id.
        const planned = plan.tasks[a.task - 1];
        if (!planned) return fail(`plan ${plan.id} has no task ${a.task}`);
        const model = checkModel(a.model) ?? (a.provider === ws.worker_provider ? plan.worker_model : undefined);
        const tasks = store.list<Task>("tasks");
        const dup = tasks.find((t) => t.workspace === workspace && t.branch === a.branch);
        if (dup) return fail(`task ${dup.id} already works on branch ${a.branch}`);
        const id = tasks.reduce((m, t) => Math.max(m, t.id), 0) + 1;
        const criteria = planned?.criteria ?? [];
        const brief = [
          a.title,
          ...(criteria.length ? ["Acceptance criteria:", ...numberCriteria(criteria)] : []),
          ...(planned?.check ? [`Check command: ${planned.check}`] : []),
          ...(planned?.evidence ? [`Evidence for the PR: ${planned.evidence}`] : []),
        ].join("\n");
        manager.enqueue({
          task: id, workspace, repo: a.repo, title: a.title, brief, criteria, provider: a.provider, branch: a.branch,
          playbook: planned.playbook ?? "feature",
          // The lead's model wins; then the user's pick at plan.start (for the workspace's default CLI); then the workspace default.
          ...(model ? { model } : {}),
          // The user's permission mode at plan.start (docs/protocol.md, "Permission modes"); absent = auto.
          ...(plan.worker_permission ? { permission: plan.worker_permission } : {}),
          ...(planned?.check ? { check: planned.check } : {}),
        });
        return done(`Task ${id} (plan task ${a.task}) queued on branch ${a.branch} with ${a.provider}${model ? ` (model ${model})` : ""}. Refer to it as task ${id} from now on.`);
      }),

    message: (workspace, a) =>
      guard(() => {
        if (!own(workspace, a.task)) return fail(`unknown task: ${a.task}`);
        if (a.criteria_add?.length) manager.addCriteria(a.task, a.criteria_add);
        const text = [
          ...(a.brief_add ? [a.brief_add] : []),
          ...(a.criteria_add?.length ? ["New acceptance criteria:", ...a.criteria_add.map((c) => `- ${c}`)] : []),
        ].join("\n");
        store.transaction((tx) => tx.appendEvent(`worker:${a.task}`, { type: "message", role: "user", text }));
        manager.resume(a.task, text);
        return done(`Sent to the worker of task ${a.task}`);
      }),

    stop: (workspace, task) =>
      guard(async () => {
        if (!own(workspace, task)) return fail(`unknown task: ${task}`);
        await manager.stopTask(task);
        return done(`Task ${task} stopped; the branch is kept`);
      }),

    handoff: (workspace, a) =>
      guard(async () => {
        if (!own(workspace, a.task)) return fail(`unknown task: ${a.task}`);
        await manager.handoff(a.task, a.to as WorkerProvider, a.note);
        return done(`Task ${a.task} handed to ${a.to}`);
      }),

    runCheck: (workspace, task) =>
      guard(async () => {
        if (!own(workspace, task)) return fail(`unknown task: ${task}`);
        const r = await manager.checkNow(task);
        if (r.command === null) return done("No check command is set for this repo");
        return { ok: r.ok, text: `${r.ok ? "Passed" : "Failed"}: ${r.command}\n${truncate(r.output, 4000)}`.trim() };
      }),

    listTasks: (workspace) =>
      guard(() => {
        const tasks = store.list<Task>("tasks", workspace).sort((a, b) => a.id - b.id);
        return done(tasks.length ? tasks.map((t) => `${t.id} | ${t.title} | ${statusText(t)}`).join("\n") : "No tasks yet");
      }),

    readTask: (workspace, task) =>
      guard(() => {
        const t = own(workspace, task);
        if (!t) return fail(`unknown task: ${task}`);
        const log = store.readEvents(`worker:${task}`);
        // Only the latest run: what the worker said since its last instruction (older runs read as current otherwise).
        const lastAsk = log.map((e) => e.type === "message" && (e as { role?: string }).role === "user").lastIndexOf(true);
        const said = log.slice(lastAsk + 1).filter((e) => e.type === "message" && (e as { role?: string }).role === "assistant").slice(-3).map((e) => (e as { text: string }).text);
        // Repeated calls (a worker polling its own background task) fold into one line with a count.
        const acts: string[] = [];
        let prev = "";
        let n = 0;
        for (const e of log.filter((e) => e.type === "tool_call")) {
          const a = `${(e as { kind: string }).kind} ${(e as { target: string }).target}`;
          if (a === prev) n += 1;
          else {
            if (prev) acts.push(n > 1 ? `${prev} (x${n})` : prev);
            prev = a;
            n = 1;
          }
        }
        if (prev) acts.push(n > 1 ? `${prev} (x${n})` : prev);
        acts.splice(0, Math.max(0, acts.length - 6));
        const pr = store.list<PullRequest>("prs", workspace).filter((p) => p.task === task).sort((a, b) => b.id - a.id)[0];
        const checks = log.filter((e) => e.type === "check").slice(-2).map((e) => `${(e as { ok: boolean }).ok ? "pass" : "fail"}: ${(e as { command: string }).command}`);
        const lines = [
          `Task ${t.id}: ${t.title}`, `Status: ${statusText(t)}`, `Provider: ${t.provider}${t.model ? ` (${t.model})` : ""}`, `Branch: ${t.branch || "(not created yet)"}`,
          ...(acts.length ? ["Recent activity:", ...acts.map((a) => `- ${a}`)] : []),
          ...(checks.length ? ["Checks:", ...checks.map((c) => `- ${c}`)] : []),
          ...(said.length ? ["Worker said (latest run):", truncate(said.join("\n\n"), 2000)] : []),
          ...(pr?.summary ? [`Summary on PR ${pr.id} (${pr.state}):`, truncate(pr.summary, 1500)] : []),
        ];
        return done(lines.join("\n"));
      }),

    readEvidence: (workspace, prId) =>
      guard(() => {
        const pr = store.get<PullRequest>("prs", String(prId));
        if (!pr || pr.workspace !== workspace) return fail(`unknown pr: ${prId}`);
        const log: WorkerEvent[] = store.readEvents(`worker:${pr.task}`) as unknown as WorkerEvent[];
        const lines = [`PR ${pr.id}: ${pr.title}`, `Oasis check: ${pr.oasis_check}`, `Files: ${pr.files.length}`];
        for (const e of log) {
          if (e.type === "check") lines.push(`Check ${e.ok ? "passed" : "failed"}: ${e.command}${e.output ? `\n${truncate(e.output, 1500)}` : ""}`);
          if (e.type === "evidence") lines.push(`Evidence (${e.kind}): ${e.caption}`);
        }
        return done(lines.join("\n"));
      }),
  };
}

/** The brief's numbered criteria. A plan's own leading numbers ("0. Order of work") are dropped, so the worker ticks
 *  boxes by the brief's numbers, which are the ones Oasis reads back. */
export function numberCriteria(criteria: string[]): string[] {
  return criteria.map((c, i) => `${i + 1}. ${c.replace(/^\s*\d+[.)]\s+/, "")}`);
}
