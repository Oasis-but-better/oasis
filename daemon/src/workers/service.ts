// Stream E's side of the seam with the lead tools (`../tools/workerService.ts`): the `WorkerService`
// over the `WorkerManager`. Every call takes the workspace first and never touches another workspace's task.

import type { Plan, PullRequest, Task, WorkerEvent, WorkerProvider } from "../contract/index.ts";
import type { Store } from "../store/index.ts";
import type { ServiceResult, WorkerService } from "../tools/workerService.ts";
import type { WorkerManager } from "./manager.ts";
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
        const ws = store.get<{ id: string; repos: { id: string }[] }>("workspaces", workspace);
        if (!ws) return fail(`unknown workspace: ${workspace}`);
        if (!ws.repos.some((r) => r.id === a.repo)) return fail(`unknown repo: ${a.repo}`);
        const plan = store.list<Plan>("plans", workspace).filter((p) => p.started).sort((x, y) => y.version - x.version)[0];
        if (!plan) return fail("no started plan: propose a plan and wait for the user to start it");
        if (store.get("tasks", String(a.task))) return fail(`task ${a.task} already exists`);
        const planned = plan.tasks[a.task - 1];
        const criteria = planned?.criteria ?? [];
        const brief = [
          a.title,
          ...(criteria.length ? ["Acceptance criteria:", ...criteria.map((c) => `- ${c}`)] : []),
          ...(planned?.check ? [`Check command: ${planned.check}`] : []),
        ].join("\n");
        manager.enqueue({ task: a.task, workspace, repo: a.repo, title: a.title, brief, criteria, provider: a.provider, branch: a.branch });
        return done(`Task ${a.task} queued on branch ${a.branch} with ${a.provider}`);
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
        const said = log.filter((e) => e.type === "message" && (e as { role?: string }).role === "assistant").slice(-3).map((e) => (e as { text: string }).text);
        const acts = log.filter((e) => e.type === "tool_call").slice(-5).map((e) => `${(e as { kind: string }).kind} ${(e as { target: string }).target}`);
        const checks = log.filter((e) => e.type === "check").slice(-2).map((e) => `${(e as { ok: boolean }).ok ? "pass" : "fail"}: ${(e as { command: string }).command}`);
        const lines = [
          `Task ${t.id}: ${t.title}`, `Status: ${statusText(t)}`, `Provider: ${t.provider}`, `Branch: ${t.branch || "(not created yet)"}`,
          ...(acts.length ? ["Recent activity:", ...acts.map((a) => `- ${a}`)] : []),
          ...(checks.length ? ["Checks:", ...checks.map((c) => `- ${c}`)] : []),
          ...(said.length ? ["Worker said:", truncate(said.join("\n\n"), 2000)] : []),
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
