import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBus, type BusTopics } from "../core/index.ts";
import type { GitHub } from "../github/gh.ts";
import { git } from "../github/git.ts";
import { Store } from "../store/index.ts";
import { tmpRoot } from "../cli/testkit.ts";
import { FactoryRunner, type SandcastleExecutor } from "./engine.ts";
import { createFactoryHandlers } from "./handlers.ts";

const root = tmpRoot();

async function initRepo(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, "init", "-b", "main");
  await git(dir, "config", "user.email", "test@oasis.local");
  await git(dir, "config", "user.name", "Oasis Test");
  await git(dir, "commit", "--allow-empty", "-m", "init");
}

describe("FactoryRunner", () => {
  it("runs plan -> parallel implement + review -> open PR -> auto-merge", async () => {
    const dir = root.dir();
    const repoDir = join(dir, "repo");
    await initRepo(repoDir);

    const store = new Store({ dataDir: join(dir, "data") });
    store.upsert("workspaces", "app", {
      id: "app",
      name: "app",
      folder: dir,
      managed: true,
      archived: false,
      repos: [{ id: "me/app", workspace: "app", path: repoDir, check: null, default_branch: "main" }],
    });
    const bus = createBus<BusTopics>();
    const events: { entity: string; id: string; value: unknown }[] = [];
    bus.on("state", (e) => events.push(e));

    const gh = {
      defaultMergeMethod: vi.fn(async () => "squash" as const),
      mergePr: vi.fn(async () => undefined),
      deleteBranch: vi.fn(async () => undefined),
      prDetail: vi.fn(async () => ({ number: 101, state: "merged", branch: "oasis/issue-1", headSha: "0".repeat(40) })),
    } as unknown as GitHub;

    let round = 0;
    const executor: SandcastleExecutor = {
      plan: vi.fn(async () => {
        round++;
        return round === 1
          ? [
              { id: "1", title: "First feature", branch: "oasis/issue-1" },
              { id: "2", title: "Second feature", branch: "oasis/issue-2" },
            ]
          : [];
      }),
      executeAndReview: vi.fn(async ({ branch, onPhase }) => {
        onPhase("implementing", "writing tests");
        onPhase("reviewing", "cold review ok");
        return { ahead: true, lastLog: `done ${branch}` };
      }),
    };

    let prSeq = 100;
    const runner = new FactoryRunner({
      store,
      bus,
      gh,
      executor,
      listIssues: async () => [
        { number: 1, title: "First feature" },
        { number: 2, title: "Second feature" },
      ],
      openPr: async ({ branch }) => ({ number: ++prSeq, url: `https://github.com/me/app/pull/${prSeq}?b=${branch}` }),
    });

    try {
      const st = runner.startLoop({ workspace: "app", repo: "me/app", sandbox: "seatbelt", max_concurrency: 2, auto_merge: true });
      expect(st.running).toBe(true);
      await runner.waitLoop("app", "me/app");

      expect(executor.plan).toHaveBeenCalledTimes(2);
      expect(executor.executeAndReview).toHaveBeenCalledTimes(2);
      expect(gh.mergePr).toHaveBeenCalledTimes(2);

      const runs = runner.listRuns().sort((a, b) => a.issue_number - b.issue_number);
      expect(runs).toHaveLength(2);
      expect(runs[0]?.phase).toBe("done");
      expect(runs[0]?.pr_number).toBe(101);
      expect(runs[1]?.phase).toBe("done");
      expect(runs[1]?.pr_number).toBe(102);
      expect(events.some((e) => e.entity === "factory_state")).toBe(true);
    } finally {
      runner.close();
      store.close();
    }
  });

  it("marks run failed when no commits are produced and supports retry + command handlers", async () => {
    const dir = root.dir();
    const repoDir = join(dir, "repo");
    await initRepo(repoDir);

    const store = new Store({ dataDir: join(dir, "data") });
    store.upsert("workspaces", "app", {
      id: "app",
      name: "app",
      folder: dir,
      managed: true,
      archived: false,
      repos: [{ id: "me/app", workspace: "app", path: repoDir, check: null, default_branch: "main" }],
    });
    const bus = createBus<BusTopics>();
    const gh = {} as GitHub;

    let attempt = 0;
    const executor: SandcastleExecutor = {
      plan: vi.fn(async () => [{ id: "7", title: "Bug fix", branch: "oasis/issue-7" }]),
      executeAndReview: vi.fn(async ({ onPhase }) => {
        attempt++;
        onPhase("implementing");
        return { ahead: attempt > 1 };
      }),
    };

    const runner = new FactoryRunner({
      store,
      bus,
      gh,
      executor,
      listIssues: async () => [{ number: 7, title: "Bug fix" }],
      openPr: async () => ({ number: 77, url: "https://github.com/me/app/pull/77" }),
    });

    try {
      const handlers = createFactoryHandlers(runner);
      const startH = handlers.find((h) => h.cmd === "factory.start")!;
      await startH.prepare!({ workspace: "app", repo: "me/app", max_iterations: 1, auto_merge: false }, { store, bus } as never);
      await runner.waitLoop("app", "me/app");

      const first = runner.listRuns()[0]!;
      expect(first.phase).toBe("failed");
      expect(first.error).toContain("No commits produced");

      const retried = await runner.retryRun(first.id);
      expect(retried.phase).toBe("pr_open");
      expect(retried.pr_number).toBe(77);
    } finally {
      runner.close();
      store.close();
    }
  });
});
