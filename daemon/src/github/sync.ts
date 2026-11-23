// Keeps open PRs in step with GitHub: a merge, close, check result or review done on GitHub (or by another tool)
// reaches the app and the lead. Runs every minute while the daemon is up; one `gh pr view` per open PR with a number.

import type { PullRequest, Task } from "../contract/index.ts";
import type { Bus } from "../core/interfaces.ts";
import type { Store } from "../store/index.ts";
import type { GitHub, PrStatus } from "./gh.ts";

export const SYNC_MS = 60_000;

export async function syncPrs(deps: { store: Store; bus: Bus; gh: GitHub }): Promise<number> {
  const { store, bus, gh } = deps;
  let changed = 0;
  for (const pr of store.list<PullRequest>("prs")) {
    if (pr.state !== "open" || pr.number === undefined || !pr.repo) continue;
    let s: PrStatus;
    try {
      s = await gh.viewPr(pr.repo, pr.number);
    } catch {
      continue; // offline or gh signed out: try again next round
    }
    const next: PullRequest = { ...pr, state: s.state, url: s.url };
    if (s.checks) next.checks = s.checks; else delete next.checks;
    if (s.review) next.review = s.review; else delete next.review;
    if (JSON.stringify(next) === JSON.stringify(pr)) continue;
    changed++;
    store.transaction((tx) => {
      tx.upsert("prs", String(pr.id), next, pr.workspace);
      tx.afterCommit(() => bus.emit("state", { entity: "pr", id: String(pr.id), value: next }));
      if (s.state === "open") return;
      // Merged or closed on GitHub: the task ends the same way as from the app, and the lead hears of it.
      const task = tx.get<Task>("tasks", String(pr.task));
      if (task) {
        const t: Task = { ...task, status: s.state === "merged" ? { kind: "merged", pr: pr.id } : { kind: "stopped" } };
        tx.upsert("tasks", String(task.id), t, task.workspace);
        tx.afterCommit(() => bus.emit("state", { entity: "task", id: String(t.id), value: t }));
      }
      tx.appendEvent(`agent:${pr.workspace}`, {
        type: "user_action", action: s.state === "merged" ? "merge_pr" : "close_pr", pr: pr.id, ...(pr.number ? { pr_number: pr.number } : {}), source: "github", repo: pr.repo,
      });
    });
  }
  return changed;
}

/** Starts the loop; returns its stop function. */
export function startPrSync(deps: { store: Store; bus: Bus; gh: GitHub }, every = SYNC_MS): () => void {
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    void syncPrs(deps).catch(() => 0).finally(() => { busy = false; });
  };
  tick();
  const h = setInterval(tick, every);
  return () => clearInterval(h);
}
