import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PullRequest, Task, Workspace } from "../contract/index.ts";
import { GitHub, parseDiff, parsePrNumber } from "./gh.ts";
import { createPrHandlers, SETTINGS_ID } from "./handlers.ts";
import { commitFile, exec, fakeGh, harness, makeRemote, sh, tmp, type FakeGh, type Harness } from "./testkit.ts";

let base: string;
let h: Harness;
let gh: FakeGh;
let api: GitHub;
let handlers: ReturnType<typeof createPrHandlers>;
let repoPath: string;

const run = (cmd: string, args: unknown) => exec(h, handlers.find((x) => x.cmd === cmd) as never, args);

/** Workspace "pebble" with one clone; task branch `task/<n>-x` pushed, with a worktree and an open PR. */
function addTask(n: number, file: string, text: string): PullRequest {
  const branch = `task/${n}-x`;
  const tree = join(base, "pebble", ".worktrees", `task-${n}`);
  sh(repoPath, "worktree", "add", "-b", branch, tree, "origin/main");
  commitFile(tree, file, text, `work ${n}`);
  sh(tree, "push", "-u", "origin", branch);
  const number = 100 + n;
  gh.prs.set(number, { repo: "you/pebble-api", branch });
  const pr: PullRequest = {
    id: n, workspace: "pebble", task: n, repo: "you/pebble-api", number, title: `Task ${n}`, branch,
    summary: "", oasis_check: "", files: [], state: "open", touches_ui: false,
  };
  const task = { id: n, workspace: "pebble", title: `Task ${n}`, branch, status: { kind: "prReady", pr: n } } as unknown as Task;
  h.store.upsert("prs", String(n), pr, "pebble");
  h.store.upsert("tasks", String(n), task, "pebble");
  return pr;
}

beforeEach(() => {
  base = tmp();
  h = harness();
  gh = fakeGh(base);
  api = new GitHub(gh.run);
  gh.remotes.set("you/pebble-api", makeRemote(base, "pebble-api"));
  repoPath = join(base, "pebble", "pebble-api");
  sh(base, "clone", gh.remotes.get("you/pebble-api")!, repoPath);
  sh(repoPath, "remote", "set-url", "origin", gh.remotes.get("you/pebble-api")!);
  const ws: Workspace = {
    id: "pebble", name: "Pebble", folder: join(base, "pebble"), memory: [], agent_provider: "deepseek",
    worker_provider: "claude-code", archived: false,
    repos: [{ id: "you/pebble-api", workspace: "pebble", path: repoPath, check: null, default_branch: "main" }],
  };
  h.store.upsert("workspaces", "pebble", ws, "pebble");
  handlers = createPrHandlers({ gh: api });
});
afterEach(() => h.close());

describe("gh layer", () => {
  it("parses PR urls and diffs", () => {
    expect(parsePrNumber("https://github.com/you/pebble-api/pull/62\n")).toBe(62);
    expect(() => parsePrNumber("nope")).toThrow();
    const files = parseDiff(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1,2 @@\n-x\n+y\n+z\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +0,0 @@\n-gone\n",
    );
    expect(files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.ts", 2, 1], ["b.ts", 0, 1]]);
    expect(files[0]!.diff![0]).toBe("@@ -1 +1,2 @@");
  });

  it("opens a PR after pushing the branch, updates, lists, closes", async () => {
    sh(repoPath, "checkout", "-b", "task/5-y");
    commitFile(repoPath, "y.txt", "y");
    const n = await api.openPr({ cwd: repoPath, repo: "you/pebble-api", branch: "task/5-y", base: "main", title: "T", body: "B" });
    expect(n).toBe(100);
    expect(sh(gh.remotes.get("you/pebble-api")!, "branch", "--list", "task/5-y")).toContain("task/5-y");
    commitFile(repoPath, "z.txt", "z");
    await api.updatePr({ cwd: repoPath, repo: "you/pebble-api", number: n, branch: "task/5-y", title: "T2" });
    expect(sh(gh.remotes.get("you/pebble-api")!, "log", "--oneline", "task/5-y")).toContain("edit z.txt");
    expect(gh.calls.some((c) => c.startsWith("pr edit 100 --repo you/pebble-api --title T2"))).toBe(true);
    expect(await api.listPrs("you/pebble-api")).toEqual([{ number: 100, title: "t100", branch: "task/5-y", base: "main", state: "open" }]);
    await api.closePr("you/pebble-api", 100);
    expect(gh.calls).toContain("pr close 100 --repo you/pebble-api");
  });

  it("picks the repo's default merge method", async () => {
    expect(await api.defaultMergeMethod("you/pebble-api")).toBe("squash");
    gh.methods = { squash: false, merge: true, rebase: true };
    expect(await api.defaultMergeMethod("you/pebble-api")).toBe("merge");
    gh.methods = { squash: false, merge: false, rebase: true };
    expect(await api.defaultMergeMethod("you/pebble-api")).toBe("rebase");
  });
});

describe("pr.merge", () => {
  it("uses the repo default method, marks pr and task merged, logs without a method", async () => {
    addTask(1, "one.txt", "1");
    const res = (await run("pr.merge", { pr: 1 })) as { method: string };
    expect(res.method).toBe("squash");
    expect(gh.calls).toContain("pr merge 101 --repo you/pebble-api --squash");
    expect(h.store.get<PullRequest>("prs", "1")!.state).toBe("merged");
    expect(h.store.get<Task>("tasks", "1")!.status).toEqual({ kind: "merged", pr: 1 });
    const ev = h.store.readEvents("agent:pebble").at(-1)!;
    expect(ev).toMatchObject({ type: "user_action", action: "merge_pr", pr: 1, source: "ios", repo: "you/pebble-api" });
    expect("method" in ev).toBe(false);
    expect(h.states.map((s) => s.entity)).toEqual(["pr", "task"]);
  });

  it("a local reviewed branch (no PR number) merges into the local default branch without gh; close skips gh", async () => {
    const pr = addTask(1, "one.txt", "1");
    h.store.upsert("prs", "1", { ...pr, number: undefined }, "pebble");
    const pr2 = addTask(2, "two.txt", "2");
    h.store.upsert("prs", "2", { ...pr2, number: undefined }, "pebble");
    gh.calls.length = 0;
    expect(((await run("pr.merge", { pr: 1 })) as { method: string }).method).toBe("squash");
    expect(sh(repoPath, "log", "-1", "--format=%s", "main")).toBe("Task 1");
    expect(existsSync(join(repoPath, "one.txt"))).toBe(true);
    await run("pr.close", { pr: 2 });
    expect(h.store.get<PullRequest>("prs", "2")!.state).toBe("closed");
    expect(gh.calls.filter((c) => c.startsWith("pr ") || c.startsWith("repo "))).toEqual([]);
  });

  it("removes the worktree and branch after a merge unless delete_branch is off; close removes them only when asked", async () => {
    addTask(1, "one.txt", "1");
    const tree1 = join(base, "pebble", ".worktrees", "task-1");
    const res = (await run("pr.merge", { pr: 1 })) as { kept?: string[] };
    expect(existsSync(tree1)).toBe(false);
    expect(sh(repoPath, "branch", "--list", "task/1-x")).toBe("");
    expect(gh.calls).toContain("api -X DELETE repos/you/pebble-api/git/refs/heads/task/1-x");
    expect(res.kept?.filter((k) => k !== "GitHub branch")).toEqual([]);

    h.store.upsert("settings", SETTINGS_ID, { delete_branch: false });
    addTask(2, "two.txt", "2");
    await run("pr.merge", { pr: 2 });
    expect(existsSync(join(base, "pebble", ".worktrees", "task-2"))).toBe(true);

    addTask(3, "three.txt", "3");
    await run("pr.close", { pr: 3 });
    expect(existsSync(join(base, "pebble", ".worktrees", "task-3"))).toBe(true);
    addTask(4, "four.txt", "4");
    await run("pr.close", { pr: 4, delete_branch: true });
    expect(existsSync(join(base, "pebble", ".worktrees", "task-4"))).toBe(false);
  });

  it("an explicit method wins and is logged", async () => {
    addTask(1, "one.txt", "1");
    await run("pr.merge", { pr: 1, method: "rebase" });
    expect(gh.calls).toContain("pr merge 101 --repo you/pebble-api --rebase");
    expect(h.store.readEvents("agent:pebble").at(-1)).toMatchObject({ method: "rebase" });
  });

  it("refuses a PR that is not open", async () => {
    const pr = addTask(1, "one.txt", "1");
    h.store.upsert("prs", "1", { ...pr, state: "closed" }, "pebble");
    await expect(run("pr.merge", { pr: 1 })).rejects.toThrow(/not open/);
    await expect(run("pr.merge", { pr: 99 })).rejects.toThrow(/unknown pr/);
  });

  it("rebases other open task branches onto the new main and pushes them", async () => {
    addTask(1, "one.txt", "1");
    addTask(2, "two.txt", "2");
    const res = (await run("pr.merge", { pr: 1 })) as { rebased: { pr: number; status: string }[] };
    expect(res.rebased).toEqual([expect.objectContaining({ pr: 2, status: "rebased" })]);
    const tree2 = join(base, "pebble", ".worktrees", "task-2");
    expect(sh(tree2, "log", "--oneline")).toContain("Merge task/1-x"); // sits on top of the merge
    const remote = gh.remotes.get("you/pebble-api")!;
    expect(sh(remote, "merge-base", "--is-ancestor", "main", "task/2-x") === "").toBe(true);
  });

  it("a conflict aborts the rebase, leaves the branch as it was, and is reported", async () => {
    addTask(1, "same.txt", "from one");
    addTask(2, "same.txt", "from two");
    const tree2 = join(base, "pebble", ".worktrees", "task-2");
    const before = sh(tree2, "rev-parse", "HEAD");
    const res = (await run("pr.merge", { pr: 1 })) as { rebased: { pr: number; status: string }[] };
    expect(res.rebased[0]).toMatchObject({ pr: 2, task: 2, status: "conflict" });
    expect(sh(tree2, "rev-parse", "HEAD")).toBe(before);
    expect(sh(tree2, "status", "--porcelain")).toBe("");
  });

  it("pr.merge hands a conflict to the onRebaseConflict hook (the task goes back to its worker)", async () => {
    const seen: { task: number; pr: number; status: string }[] = [];
    handlers = createPrHandlers({ gh: api, onRebaseConflict: (r) => seen.push(r) });
    addTask(1, "same.txt", "from one");
    addTask(2, "same.txt", "from two");
    addTask(3, "other.txt", "3");
    await run("pr.merge", { pr: 1 });
    expect(seen).toEqual([expect.objectContaining({ task: 2, pr: 2, status: "conflict" })]);
  });

  it("skips a dirty worktree, and does nothing when auto_rebase is off", async () => {
    addTask(1, "one.txt", "1");
    addTask(2, "two.txt", "2");
    (await import("node:fs")).writeFileSync(join(base, "pebble", ".worktrees", "task-2", "wip.txt"), "wip");
    const res = (await run("pr.merge", { pr: 1 })) as { rebased: { status: string }[] };
    expect(res.rebased[0]!.status).toBe("skipped");

    addTask(3, "three.txt", "3");
    h.store.upsert("settings", SETTINGS_ID, { auto_rebase: false });
    const off = (await run("pr.merge", { pr: 3 })) as { rebased: unknown[] };
    expect(off.rebased).toEqual([]);
  });
});

describe("pr.merge rebase failure", () => {
  it("a failed fetch never fails the merge; the error lands in rebased[]", async () => {
    addTask(1, "one.txt", "1");
    addTask(2, "two.txt", "2");
    const gone = join(base, "gone.git");
    const orig = gh.run;
    gh.run = async (args, opts) => {
      const r = await orig(args, opts);
      if (args[0] === "pr" && args[1] === "merge") sh(repoPath, "remote", "set-url", "origin", gone);
      return r;
    };
    handlers = createPrHandlers({ gh: new GitHub(gh.run) });
    const res = (await run("pr.merge", { pr: 1 })) as { merged: boolean; rebased: { pr: number; status: string; detail?: string }[] };
    expect(res.merged).toBe(true);
    expect(res.rebased).toEqual([expect.objectContaining({ pr: 2, status: "skipped", detail: expect.stringMatching(/rebase failed/) })]);
    expect(h.store.get<PullRequest>("prs", "1")!.state).toBe("merged");
  });

  it("state frames go out only after commit", async () => {
    h.store.runCommand("x", (tx) => {
      tx.afterCommit(() => h.bus.emit("state", { entity: "pr", id: "z", value: null }));
      expect(h.states).toHaveLength(0);
    });
    expect(h.states).toHaveLength(1);
  });
});

describe("pr.close and pr.diff", () => {
  it("close marks the pr closed, stops the task, logs it", async () => {
    addTask(1, "one.txt", "1");
    await run("pr.close", { pr: 1 });
    expect(gh.calls).toContain("pr close 101 --repo you/pebble-api");
    expect(h.store.get<PullRequest>("prs", "1")!.state).toBe("closed");
    expect(h.store.get<Task>("tasks", "1")!.status).toEqual({ kind: "stopped" });
    expect(h.store.readEvents("agent:pebble").at(-1)).toMatchObject({ action: "close_pr", pr: 1 });
  });

  it("diff replies with a pr_diff state frame and stores nothing", async () => {
    addTask(1, "one.txt", "1");
    const before = h.store.list("prs", "pebble");
    await run("pr.diff", { pr: 1 });
    expect(h.store.list("prs", "pebble")).toEqual(before);
    const frame = h.states.at(-1)!;
    expect(frame).toMatchObject({ entity: "pr_diff", id: "1" });
    expect(frame.value).toMatchObject({ pr: 1, files: [{ path: "src/a.ts", added: 2, removed: 1 }] });
  });
});
