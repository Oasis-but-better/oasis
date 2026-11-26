import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RepoCheckResult, Workspace } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import { GitHub, parseDiff, parsePrNumber } from "./gh.ts";
import { createRepoAndPrHandlers, SETTINGS_ID } from "./handlers.ts";
import { RepoReader } from "./overview.ts";
import { commitFile, exec, fakeGh, harness, makeRemote, sh, tmp, type FakeGh, type Harness } from "./testkit.ts";

let base: string;
let h: Harness;
let gh: FakeGh;
let api: GitHub;
let readers: RepoReader;
let handlers: ReturnType<typeof createRepoAndPrHandlers>;
let repoPath: string;
let barePath: string;

const run = (cmd: string, args: unknown) => exec(h, handlers.find((x) => x.cmd === cmd) as never, args);

function seedPr(number: number, branch: string, file = "feature.txt"): void {
  sh(repoPath, "checkout", "-b", branch);
  commitFile(repoPath, file, "change\n", `feat ${branch}`);
  sh(repoPath, "push", "-u", "origin", branch);
  sh(repoPath, "checkout", "main");
  gh.prs.set(number, { repo: "you/pebble-api", branch });
}

beforeEach(() => {
  base = tmp();
  h = harness();
  gh = fakeGh(base);
  api = new GitHub(gh.run);
  barePath = makeRemote(base, "pebble-api");
  gh.remotes.set("you/pebble-api", barePath);
  repoPath = join(base, "pebble", "pebble-api");
  sh(base, "clone", barePath, repoPath);
  sh(repoPath, "remote", "set-url", "origin", barePath);
  readers = new RepoReader({ store: h.store, gh: api, clock: fixedClock() });
  const ws: Workspace = {
    id: "pebble",
    name: "Pebble",
    folder: join(base, "pebble"),
    archived: false,
    repos: [{ id: "you/pebble-api", workspace: "pebble", path: repoPath, check: "echo ok", default_branch: "main" }],
  };
  h.store.upsert("workspaces", "pebble", ws, "pebble");
  handlers = createRepoAndPrHandlers({ gh: api, repos: readers });
});
afterEach(() => h.close());

describe("gh layer", () => {
  it("parses PR urls and diffs", () => {
    expect(parsePrNumber("https://github.com/you/pebble-api/pull/62\n")).toBe(62);
    expect(() => parsePrNumber("nope")).toThrow();
    const files = parseDiff(
      "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ a/a.ts\n@@ -1 +1,2 @@\n-x\n+y\n+z\ndiff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +0,0 @@\n-gone\n",
    );
    expect(files.map((f) => [f.path, f.added, f.removed])).toEqual([["a.ts", 2, 1], ["b.ts", 0, 1]]);
    expect(files[0]!.diff![0]).toBe("@@ -1 +1,2 @@");
  });

  it("opens, updates, lists, and closes PRs", async () => {
    sh(repoPath, "checkout", "-b", "task/5-y");
    commitFile(repoPath, "y.txt", "y");
    const n = await api.openPr({ cwd: repoPath, repo: "you/pebble-api", branch: "task/5-y", base: "main", title: "T", body: "B" });
    expect(n).toBe(100);
    expect(sh(barePath, "branch", "--list", "task/5-y")).toContain("task/5-y");
    commitFile(repoPath, "z.txt", "z");
    await api.updatePr({ cwd: repoPath, repo: "you/pebble-api", number: n, branch: "task/5-y", title: "T2" });
    expect(sh(barePath, "log", "--oneline", "task/5-y")).toContain("edit z.txt");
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

describe("repo.fetch, repo.pull, repo.checkout", () => {
  it("fetches remote updates, refuses pull on dirty tree, then fast-forwards on clean tree", async () => {
    const peer = tmp("oasis-peer-");
    sh(peer, "clone", barePath, "clone");
    commitFile(join(peer, "clone"), "upstream.txt", "from remote\n", "upstream change");
    sh(join(peer, "clone"), "push", "origin", "main");

    const fetchRes = (await run("repo.fetch", { workspace: "pebble", repo: "you/pebble-api" })) as { fetched: boolean; behind: number };
    expect(fetchRes).toMatchObject({ fetched: true, behind: 1 });

    // Dirty tracked file blocks pull before altering git state.
    commitFile(repoPath, "upstream.txt", "conflict?");
    // Reset index/commit so we instead create uncommitted modification on tracked README.md:
    sh(repoPath, "reset", "--hard", "HEAD~1");
    await import("node:fs").then((fs) => fs.writeFileSync(join(repoPath, "README.md"), "dirty tracked change\n"));
    await expect(run("repo.pull", { workspace: "pebble", repo: "you/pebble-api" })).rejects.toThrow("uncommitted changes");

    sh(repoPath, "checkout", "--", "README.md");
    const pullRes = (await run("repo.pull", { workspace: "pebble", repo: "you/pebble-api" })) as { pulled: boolean; behind: number };
    expect(pullRes).toMatchObject({ pulled: true, behind: 0 });
    expect(h.states.some((s) => s.entity === "repo_overview" && s.id === "pebble|you/pebble-api")).toBe(true);
  });

  it("checks out an existing branch and emits updated repo_overview", async () => {
    sh(repoPath, "checkout", "-b", "feat/remote-git");
    commitFile(repoPath, "feat.txt", "1\n");
    sh(repoPath, "checkout", "main");

    const res = (await run("repo.checkout", { workspace: "pebble", repo: "you/pebble-api", branch: "feat/remote-git" })) as { ok: boolean; branch: string };
    expect(res).toEqual({ ok: true, branch: "feat/remote-git" });
    expect(sh(repoPath, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("feat/remote-git");
  });
});

describe("repo.run_check", () => {
  it("runs the workspace repo check locally and emits repo_check state", async () => {
    const res = (await run("repo.run_check", { workspace: "pebble", repo: "you/pebble-api" })) as RepoCheckResult;
    expect(res).toMatchObject({
      workspace: "pebble",
      repo: "you/pebble-api",
      command: "echo ok",
      ok: true,
      exit_code: 0,
      output: "ok",
    });
    const state = h.states.find((s) => s.entity === "repo_check" && s.id === "pebble|you/pebble-api");
    expect(state?.value).toMatchObject({ ok: true, exit_code: 0 });
  });

  it("captures non-zero exit status cleanly and throws when no check is set", async () => {
    const ws = h.store.get<Workspace>("workspaces", "pebble")!;
    h.store.upsert("workspaces", "pebble", {
      ...ws,
      repos: [{ ...ws.repos[0]!, check: "echo fail >&2; exit 2" }],
    }, "pebble");
    const failRes = (await run("repo.run_check", { workspace: "pebble", repo: "you/pebble-api" })) as RepoCheckResult;
    expect(failRes).toMatchObject({ ok: false, exit_code: 2, output: "fail" });

    h.store.upsert("workspaces", "pebble", {
      ...ws,
      repos: [{ ...ws.repos[0]!, check: null }],
    }, "pebble");
    await expect(run("repo.run_check", { workspace: "pebble", repo: "you/pebble-api" })).rejects.toThrow("no test command");
  });
});

describe("pr.merge and pr.close", () => {
  it("merges an open GitHub PR, deletes branch when enabled, and emits overview + pr updates", async () => {
    seedPr(101, "feat/one");
    const res = (await run("pr.merge", { workspace: "pebble", repo: "you/pebble-api", number: 101 })) as {
      merged: boolean; method: string; branch_deleted?: boolean;
    };
    expect(res).toMatchObject({ merged: true, method: "squash", branch_deleted: true });
    expect(gh.calls).toContain("pr merge 101 --repo you/pebble-api --squash");
    expect(gh.prs.get(101)?.state).toBe("MERGED");
    expect(h.states.map((s) => s.entity)).toContain("repo_overview");
    expect(h.states.map((s) => s.entity)).toContain("gh_pr");
  });

  it("respects merge_method and delete_branch settings, and closes open PRs", async () => {
    seedPr(102, "feat/two", "two.txt");
    h.store.upsert("settings", SETTINGS_ID, { merge_method: "rebase", delete_branch: false });
    gh.methods = { squash: true, merge: true, rebase: true };
    const mergeRes = (await run("pr.merge", { workspace: "pebble", repo: "you/pebble-api", number: 102 })) as { method: string };
    expect(mergeRes.method).toBe("rebase");
    expect(gh.calls).toContain("pr merge 102 --repo you/pebble-api --rebase");
    expect(gh.calls.some((c) => c.includes("--delete"))).toBe(false);

    seedPr(103, "feat/three", "three.txt");
    const closeRes = (await run("pr.close", { workspace: "pebble", repo: "you/pebble-api", number: 103 })) as { closed: boolean };
    expect(closeRes).toMatchObject({ closed: true });
    expect(gh.calls).toContain("pr close 103 --repo you/pebble-api");
    expect(gh.prs.get(103)?.state).toBe("CLOSED");
  });
});
