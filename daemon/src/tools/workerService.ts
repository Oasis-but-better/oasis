// The seam between the lead tools (stream D) and the workers (stream E).
// E implements `WorkerService`; D's `oasis.*` tools call it. D tests use a fake.

import type { WorkerProvider } from "../contract/index.ts";

/** What a service call tells the lead. `text` is shown to the model as the tool output. */
export interface ServiceResult {
  ok: boolean;
  text: string;
}

export interface WorkerService {
  /** Start a worker for `task` in a new worktree on `branch`. Refuses unless the task is in a started plan. */
  start(workspace: string, a: { task: number; title: string; repo: string; branch: string; provider: WorkerProvider; model?: string }): Promise<ServiceResult>;
  /** Add to the brief or the acceptance criteria and resume the worker. */
  message(workspace: string, a: { task: number; brief_add?: string; criteria_add?: string[] }): Promise<ServiceResult>;
  stop(workspace: string, task: number): Promise<ServiceResult>;
  /** Move the task to another provider with a note; the new worker starts from the branch. */
  handoff(workspace: string, a: { task: number; to: WorkerProvider; note?: string }): Promise<ServiceResult>;
  runCheck(workspace: string, task: number): Promise<ServiceResult>;
  /** One line per task: id, title, status. */
  listTasks(workspace: string): Promise<ServiceResult>;
  /** Status, activity and a summary of the worker transcript. */
  readTask(workspace: string, task: number): Promise<ServiceResult>;
  /** The evidence collected for a PR (check output, screenshots described as text). */
  readEvidence(workspace: string, pr: number): Promise<ServiceResult>;
}
