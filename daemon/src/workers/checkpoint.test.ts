import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { commitFile, sh, tmp } from "../github/testkit.ts";
import { checkpointScope, listCheckpoints, pruneRefs, pruneTask, recordCheckpoint, revertToCheckpoint, runDiff, scopePrefix } from "./checkpoint.ts";

function repo(): string {
  const dir = tmp("oasis-cp-");
  sh(dir, "init", "-q", "-b", "main");
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "T");
  commitFile(dir, "seed.txt", "seed\n", "seed");
  sh(dir, "checkout", "-q", "-b", "task/1-x");
  return dir;
}

describe("checkpoints", () => {
  it("keep uncommitted and new files on a hidden ref without touching the index or branch", async () => {
    const dir = repo();
    writeFileSync(join(dir, "seed.txt"), "changed\n");
    writeFileSync(join(dir, "new.txt"), "new\n");
    const head = sh(dir, "rev-parse", "HEAD").trim();
    const cp = await recordCheckpoint(dir, 1);
    expect(cp).toMatchObject({ run: 1, ref: "refs/oasis/task-1/run-1", parent: head });
    expect(sh(dir, "rev-parse", "HEAD").trim()).toBe(head);
    expect(sh(dir, "status", "--porcelain")).toContain("?? new.txt");
    expect(sh(dir, "show", `${cp.commit}:new.txt`)).toBe("new");
    expect(sh(dir, "branch", "--contains", cp.commit).trim()).toBe("");
    const second = await recordCheckpoint(dir, 1);
    expect(second.run).toBe(2);
    expect((await listCheckpoints(dir, 1)).map((c) => c.run)).toEqual([1, 2]);
  });

  it("a run's diff is against the run before, the first against the base", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "a\n");
    await recordCheckpoint(dir, 1);
    writeFileSync(join(dir, "b.txt"), "b\n");
    await recordCheckpoint(dir, 1);
    expect((await runDiff(dir, 1, 1, "main")).files.map((f) => f.path)).toEqual(["a.txt"]);
    const two = await runDiff(dir, 1, 2, "main");
    expect(two.files.map((f) => [f.path, f.added, f.removed])).toEqual([["b.txt", 1, 0]]);
    await expect(runDiff(dir, 1, 9, "main")).rejects.toThrow(/no checkpoint/);
  });

  it("revert restores files and commits as of the checkpoint and saves the state before", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "after run 1\n");
    await recordCheckpoint(dir, 1);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "run 1 work");
    commitFile(dir, "b.txt", "run 2\n", "run 2 work");
    writeFileSync(join(dir, "c.txt"), "untracked\n");
    await recordCheckpoint(dir, 1);
    const r = await revertToCheckpoint(dir, 1, 1);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("after run 1\n");
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect(existsSync(join(dir, "c.txt"))).toBe(false);
    expect(sh(dir, "log", "--format=%s").trim().split("\n")[0]).toBe("seed");
    expect(sh(dir, "status", "--porcelain")).toContain("?? a.txt");
    expect(r.saved).toMatch(/^refs\/oasis\/task-1\/before-revert-1-\d+$/);
    expect(sh(dir, "show", `${r.saved}:c.txt`)).toBe("untracked");
    // The saved state is not a run checkpoint.
    expect((await listCheckpoints(dir, 1)).map((c) => c.run)).toEqual([1, 2]);
  });

  it("a second revert keeps the first saved state", async () => {
    const dir = repo();
    writeFileSync(join(dir, "a.txt"), "one\n");
    await recordCheckpoint(dir, 1);
    writeFileSync(join(dir, "a.txt"), "two\n");
    const first = await revertToCheckpoint(dir, 1, 1);
    writeFileSync(join(dir, "a.txt"), "three\n");
    const second = await revertToCheckpoint(dir, 1, 1);
    expect(second.saved).not.toBe(first.saved);
    expect(sh(dir, "show", `${first.saved}:a.txt`)).toBe("two");
    expect(sh(dir, "show", `${second.saved}:a.txt`)).toBe("three");
  });

  it("restores the state from before when the checkout fails", async () => {
    const dir = repo();
    const head = sh(dir, "rev-parse", "HEAD").trim();
    // A checkpoint whose tree names a blob that is not there: the checkout fails half way.
    const tree = execFileSync("git", ["mktree", "--missing"], { cwd: dir, input: `100644 blob ${"1".repeat(40)}\tgone.txt\n`, encoding: "utf8" }).trim();
    const commit = sh(dir, "commit-tree", tree, "-p", head, "-m", "bad").trim();
    sh(dir, "update-ref", "refs/oasis/task-1/run-1", commit);
    writeFileSync(join(dir, "seed.txt"), "edited\n");
    writeFileSync(join(dir, "keep.txt"), "untracked\n");
    await expect(revertToCheckpoint(dir, 1, 1)).rejects.toThrow();
    expect(readFileSync(join(dir, "seed.txt"), "utf8")).toBe("edited\n");
    expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("untracked\n");
    expect(sh(dir, "rev-parse", "HEAD").trim()).toBe(head);
  });

  it("scopes refs by machine and workspace and prunes a task's refs", async () => {
    const dir = repo();
    const a = checkpointScope("mac-1", "ws a");
    const b = checkpointScope("mac-2", "ws a");
    writeFileSync(join(dir, "a.txt"), "a\n");
    const one = await recordCheckpoint(dir, 1, a);
    const other = await recordCheckpoint(dir, 1, b);
    expect(one.ref).toBe("refs/oasis/mac-1/ws_a/task-1/run-1");
    expect(other.ref).toBe("refs/oasis/mac-2/ws_a/task-1/run-1");
    expect((await recordCheckpoint(dir, 1, a)).run).toBe(2);
    expect((await listCheckpoints(dir, 1, b)).map((c) => c.run)).toEqual([1]);
    await recordCheckpoint(dir, 2, a);
    await revertToCheckpoint(dir, 1, 1, a);
    expect(await pruneTask(dir, 1, a)).toBe(3); // run 1, run 2, before-revert
    expect(await listCheckpoints(dir, 1, a)).toEqual([]);
    expect((await listCheckpoints(dir, 2, a)).length).toBe(1);
    expect((await listCheckpoints(dir, 1, b)).length).toBe(1);
    expect(await pruneRefs(dir, scopePrefix(a))).toBe(1);
    expect((await listCheckpoints(dir, 1, b)).length).toBe(1);
  });
});
