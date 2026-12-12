import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Repo, Workspace } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import { GitHub } from "./gh.ts";
import { createRepoAndPrHandlers } from "./handlers.ts";
import { postMergeCleanup } from "./postMerge.ts";
import { commitFile, exec, fakeGh, harness, makeRemote, sh, tmp, type FakeGh, type Harness } from "./testkit.ts";

let base: string;
let barePath: string;
let repoPath: string;
let repo: Repo;

beforeEach(() => {
  base = tmp("oasis-pm-");
  barePath = makeRemote(base, "app");
  repoPath = join(base, "app");
  sh(base, "clone", barePath, repoPath);
  repo = {
    id: "you/app",
    workspace: "ws1",
    path: repoPath,
    check: null,
    default_branch: "main",
  };
});

describe("postMergeCleanup (real git repos)", () => {
  it("preserves a dirty worktree with modified tracked files", async () => {
    const wtPath = join(base, "wt-dirty");
    sh(repoPath, "worktree", "add", "-b", "feat/dirty", wtPath);
    commitFile(wtPath, "a.txt", "v1\n", "feat commit");
    sh(wtPath, "push", "-u", "origin", "feat/dirty");
    const headSha = sh(wtPath, "rev-parse", "HEAD");
    // Simulate squash merge on remote
    const other = join(base, "other");
    sh(base, "clone", barePath, other);
    commitFile(other, "a.txt", "squashed\n", "squash PR #1");
    sh(other, "push", "origin", "main");
    // Dirty tracked file in worktree
    writeFileSync(join(wtPath, "a.txt"), "uncommitted edit\n");

    const report = await postMergeCleanup({ repo, prNumber: 1, branch: "feat/dirty", headSha, clock: fixedClock() });
    expect(existsSync(wtPath)).toBe(true);
    expect(sh(repoPath, "branch", "--list", "feat/dirty")).toContain("feat/dirty");
    expect(report.kept.some((k) => k.item.includes(wtPath) && k.reason.includes("uncommitted"))).toBe(true);
    expect(report.default_updated).toBe(true);
  });

  it("preserves a worktree with untracked non-ignored files", async () => {
    const wtPath = join(base, "wt-untracked");
    sh(repoPath, "worktree", "add", "-b", "feat/untracked", wtPath);
    commitFile(wtPath, "b.txt", "v1\n", "feat commit");
    sh(wtPath, "push", "-u", "origin", "feat/untracked");
    const headSha = sh(wtPath, "rev-parse", "HEAD");
    writeFileSync(join(wtPath, "notes.txt"), "local draft\n");

    const report = await postMergeCleanup({ repo, prNumber: 2, branch: "feat/untracked", headSha, clock: fixedClock() });
    expect(existsSync(wtPath)).toBe(true);
    expect(sh(repoPath, "branch", "--list", "feat/untracked")).toContain("feat/untracked");
    expect(report.kept.some((k) => k.item.includes(wtPath) && k.reason.includes("uncommitted"))).toBe(true);
  });

  it("preserves worktree and branch when local branch has extra unmerged commits beyond PR head", async () => {
    const wtPath = join(base, "wt-extra");
    sh(repoPath, "worktree", "add", "-b", "feat/extra", wtPath);
    commitFile(wtPath, "c.txt", "v1\n", "pr commit");
    sh(wtPath, "push", "-u", "origin", "feat/extra");
    const prHeadSha = sh(wtPath, "rev-parse", "HEAD");
    // Extra local commit not in PR head
    commitFile(wtPath, "extra.txt", "v2\n", "extra local work");

    const report = await postMergeCleanup({ repo, prNumber: 3, branch: "feat/extra", headSha: prHeadSha, clock: fixedClock() });
    expect(existsSync(wtPath)).toBe(true);
    expect(sh(repoPath, "branch", "--list", "feat/extra")).toContain("feat/extra");
    expect(report.kept.some((k) => k.reason.includes("unique unmerged commits"))).toBe(true);
  });

  it("cleans up a squash-merged branch when local tip equals PR head SHA (not ancestor of main)", async () => {
    const wtPath = join(base, "wt-squash");
    sh(repoPath, "worktree", "add", "-b", "feat/squash", wtPath);
    commitFile(wtPath, "sq.txt", "v1\n", "squashable");
    sh(wtPath, "push", "-u", "origin", "feat/squash");
    const prHeadSha = sh(wtPath, "rev-parse", "HEAD");

    // Remote main gets a DIFFERENT commit SHA (squash merge)
    const other = join(base, "other-sq");
    sh(base, "clone", barePath, other);
    commitFile(other, "sq.txt", "v1\n", "feat/squash (#4)");
    sh(other, "push", "origin", "main");

    const wtReal = realpathSync.native(wtPath);
    const report = await postMergeCleanup({ repo, prNumber: 4, branch: "feat/squash", headSha: prHeadSha, clock: fixedClock() });
    expect(existsSync(wtPath)).toBe(false);
    expect(sh(repoPath, "branch", "--list", "feat/squash")).toBe("");
    expect(report.removed).toContain(`worktree ${wtReal}`);
    expect(report.removed).toContain("branch feat/squash");
    expect(report.default_updated).toBe(true);
    expect(report.kept).toEqual([]);
    expect(sh(repoPath, "log", "-1", "--pretty=%s", "main")).toBe("feat/squash (#4)");
  });

  it("cleans up a true-merged branch and fast-forwards main", async () => {
    const wtPath = join(base, "wt-merge");
    sh(repoPath, "worktree", "add", "-b", "feat/true-merge", wtPath);
    commitFile(wtPath, "m.txt", "v1\n", "feature work");
    sh(wtPath, "push", "-u", "origin", "feat/true-merge");

    const other = join(base, "other-tm");
    sh(base, "clone", barePath, other);
    sh(other, "merge", "--no-ff", "-m", "Merge feat/true-merge", "origin/feat/true-merge");
    sh(other, "push", "origin", "main");

    const report = await postMergeCleanup({ repo, prNumber: 5, branch: "feat/true-merge", clock: fixedClock() });
    expect(existsSync(wtPath)).toBe(false);
    expect(sh(repoPath, "branch", "--list", "feat/true-merge")).toBe("");
    expect(report.default_updated).toBe(true);
    expect(report.kept).toEqual([]);
  });

  it("switches clean main checkout off merged branch to default branch, deletes branch, and fast-forwards", async () => {
    sh(repoPath, "checkout", "-b", "feat/on-main");
    commitFile(repoPath, "onmain.txt", "v1\n", "on main checkout");
    sh(repoPath, "push", "-u", "origin", "feat/on-main");
    const prHeadSha = sh(repoPath, "rev-parse", "HEAD");

    const other = join(base, "other-om");
    sh(base, "clone", barePath, other);
    commitFile(other, "onmain.txt", "v1\n", "squash onmain");
    sh(other, "push", "origin", "main");

    const report = await postMergeCleanup({ repo, prNumber: 6, branch: "feat/on-main", headSha: prHeadSha, clock: fixedClock() });
    expect(existsSync(repoPath)).toBe(true);
    expect(sh(repoPath, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(sh(repoPath, "branch", "--list", "feat/on-main")).toBe("");
    expect(report.default_updated).toBe(true);
    expect(sh(repoPath, "log", "-1", "--pretty=%s", "main")).toBe("squash onmain");
  });

  it("triggers skills sync when the merged repo is the skills repo", async () => {
    sh(repoPath, "checkout", "-b", "feat/skill");
    commitFile(repoPath, "skill.md", "new skill\n", "add skill");
    sh(repoPath, "push", "-u", "origin", "feat/skill");
    const prHeadSha = sh(repoPath, "rev-parse", "HEAD");
    sh(repoPath, "checkout", "main");

    const other = join(base, "other-sk");
    sh(base, "clone", barePath, other);
    commitFile(other, "skill.md", "new skill\n", "merge skill");
    sh(other, "push", "origin", "main");

    let synced = 0;
    const report = await postMergeCleanup({
      repo,
      prNumber: 7,
      branch: "feat/skill",
      headSha: prHeadSha,
      isSkillsRepo: true,
      skillsSync: async () => {
        synced++;
        return { ok: true };
      },
      clock: fixedClock(),
    });
    expect(synced).toBe(1);
    expect(report.skills_synced).toBe(true);
  });
});

describe("pr.merge handler uses safe post-merge path", () => {
  let h: Harness;
  let gh: FakeGh;

  afterEach(() => h?.close());

  it("preserves a dirty worktree during pr.merge and emits post_merge state", async () => {
    h = harness();
    gh = fakeGh(base);
    gh.remotes.set("you/app", barePath);
    const api = new GitHub(gh.run);
    const ws: Workspace = {
      id: "ws1",
      name: "WS1",
      folder: base,
      archived: false,
      repos: [repo],
    };
    h.store.upsert("workspaces", "ws1", ws, "ws1");
    const handlers = createRepoAndPrHandlers({ gh: api, clock: fixedClock() });
    const mergeHandler = handlers.find((x) => x.cmd === "pr.merge")!;

    const wtPath = join(base, "wt-handler-dirty");
    sh(repoPath, "worktree", "add", "-b", "feat/h-dirty", wtPath);
    commitFile(wtPath, "f.txt", "1\n", "pr commit");
    sh(wtPath, "push", "-u", "origin", "feat/h-dirty");
    writeFileSync(join(wtPath, "dirty.txt"), "keep me\n");
    gh.prs.set(10, { repo: "you/app", branch: "feat/h-dirty" });

    const res = await exec(h, mergeHandler as never, { workspace: "ws1", repo: "you/app", number: 10 }) as {
      merged: boolean;
      branch_deleted: boolean;
      kept: string[];
    };
    expect(res.merged).toBe(true);
    expect(res.branch_deleted).toBe(false);
    expect(existsSync(wtPath)).toBe(true);
    expect(h.states.some((s) => s.entity === "post_merge" && s.id === "ws1|you/app")).toBe(true);
  });
});
