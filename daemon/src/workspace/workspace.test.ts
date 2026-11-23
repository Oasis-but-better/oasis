import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Workspace } from "../contract/index.ts";
import { GitHub } from "../github/gh.ts";
import { commitFile, exec, fakeGh, harness, makeRemote, sh, tmp, type FakeGh, type Harness } from "../github/testkit.ts";
import { createWorkspaceHandlers, type WorkerControl } from "./handlers.ts";
import { WorkspaceManager } from "./manager.ts";

let base: string;
let root: string;
let h: Harness;
let gh: FakeGh;
let stopped: string[];
let finished: string[];
let handlers: ReturnType<typeof createWorkspaceHandlers>;

const run = (cmd: string, args: unknown, id?: string) => {
  const handler = handlers.find((x) => x.cmd === cmd);
  if (!handler) throw new Error(`no handler ${cmd}`);
  return exec(h, handler as never, args, id);
};
const providers = { agent_provider: "deepseek", worker_provider: "claude-code" as const };
const getWs = (id: string) => h.store.get<Workspace>("workspaces", id);

beforeEach(() => {
  base = tmp();
  root = join(base, "Oasis");
  h = harness();
  gh = fakeGh(base);
  gh.remotes.set("you/pebble-api", makeRemote(base, "pebble-api"));
  gh.remotes.set("you/pebble-web", makeRemote(base, "pebble-web"));
  stopped = [];
  finished = [];
  const workers: WorkerControl = {
    async stop(w) { stopped.push(w); },
    async finish(w) { finished.push(w); },
  };
  handlers = createWorkspaceHandlers({ manager: new WorkspaceManager(new GitHub(gh.run), root), workers });
});
afterEach(() => h.close());

describe("workspace.create", () => {
  it("clones github repos under the root and stores state", async () => {
    const ws = (await run("workspace.create", {
      name: "Pebble", source: { kind: "github", repos: ["you/pebble-api", "you/pebble-web"] }, ...providers,
    })) as Workspace;
    expect(ws.id).toBe("pebble");
    expect(ws.folder).toBe(join(root, "pebble"));
    expect(ws.repos.map((r) => r.id)).toEqual(["you/pebble-api", "you/pebble-web"]);
    expect(ws.repos[0]).toMatchObject({ path: join(root, "pebble", "pebble-api"), check: null, default_branch: "main", workspace: "pebble" });
    expect(existsSync(join(ws.repos[0]!.path, "README.md"))).toBe(true);
    expect(getWs("pebble")).toEqual(ws);
    expect(h.store.list("repos", "pebble")).toHaveLength(2);
    expect(h.states.at(-1)).toMatchObject({ entity: "workspace", id: "pebble" });
  });

  it("removes the folder when a clone fails", async () => {
    await expect(
      run("workspace.create", { name: "Bad", source: { kind: "github", repos: ["you/pebble-api", "you/missing"] }, ...providers }),
    ).rejects.toThrow();
    expect(existsSync(join(root, "bad"))).toBe(false);
    expect(getWs("bad")).toBeUndefined();
  });

  it("rejects a duplicate name and a bad repo slug", async () => {
    const args = { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] }, ...providers };
    await run("workspace.create", args);
    await expect(run("workspace.create", args)).rejects.toThrow(/already exists/);
    await expect(
      run("workspace.create", { name: "x", source: { kind: "github", repos: ["../evil"] }, ...providers }),
    ).rejects.toThrow(/owner\/name/);
  });

  it("creates a new private repo", async () => {
    const ws = (await run("workspace.create", { name: "Fresh", source: { kind: "new", repo: "fresh-app" }, ...providers })) as Workspace;
    expect(gh.calls.some((c) => c === "repo create fresh-app --private --clone")).toBe(true);
    expect(ws.repos[0]).toMatchObject({ id: "me/fresh-app", path: join(root, "fresh", "fresh-app") });
  });

  it("uses an existing folder in place and finds repos in it", async () => {
    const ext = join(base, "mine");
    mkdirSync(join(ext, "svc"), { recursive: true });
    sh(join(ext, "svc"), "init", "-b", "main");
    const ws = (await run("workspace.create", { name: "Mine", source: { kind: "folder", path: ext }, ...providers })) as Workspace;
    expect(ws.folder).toBe(ext);
    expect(ws.repos.map((r) => r.id)).toEqual(["local/svc"]);
    await run("workspace.delete", { workspace: "mine" });
    expect(existsSync(ext)).toBe(true); // a user's folder is never deleted
    expect(getWs("mine")).toBeUndefined();
  });

  it("refuses a folder source at or inside the root, and bad repo names", async () => {
    mkdirSync(join(root, "inside"), { recursive: true });
    await expect(run("workspace.create", { name: "In", source: { kind: "folder", path: join(root, "inside") }, ...providers })).rejects.toThrow(/inside the Oasis root/);
    await expect(run("workspace.create", { name: "Root", source: { kind: "folder", path: root }, ...providers })).rejects.toThrow(/inside the Oasis root/);
    for (const bad of ["./x", "x/.", "a/..", "-a/b", "a/-b", ".a/b", "a/.b"]) {
      await expect(run("workspace.create", { name: "x", source: { kind: "github", repos: [bad] }, ...providers })).rejects.toThrow(/owner\/name/);
    }
    for (const bad of ["..", ".", "-x", ".hidden", "a/.."]) {
      await expect(run("workspace.create", { name: "y", source: { kind: "new", repo: bad }, ...providers })).rejects.toThrow(/bad repo name/);
    }
  });

  it("never deletes a workspace folder not marked managed", async () => {
    const ext = join(base, "ext2");
    mkdirSync(ext);
    h.store.upsert("workspaces", "legacy", { id: "legacy", name: "legacy", folder: ext, repos: [], memory: [], archived: false }, "legacy");
    await run("workspace.delete", { workspace: "legacy", force: true });
    expect(existsSync(ext)).toBe(true);
    expect(getWs("legacy")).toBeUndefined();
  });

  it("marks cloned workspaces managed and folder sources not", async () => {
    const ws = (await run("workspace.create", { name: "P", source: { kind: "github", repos: ["you/pebble-api"] }, ...providers })) as Workspace;
    expect(ws.managed).toBe(true);
    const ext = join(base, "ext3");
    mkdirSync(ext);
    const w2 = (await run("workspace.create", { name: "E", source: { kind: "folder", path: ext }, ...providers })) as Workspace;
    expect(w2.managed).toBe(false);
  });

  it("an empty folder has no repos", async () => {
    const ext = join(base, "empty");
    mkdirSync(ext);
    const ws = (await run("workspace.create", { name: "Empty", source: { kind: "folder", path: ext }, ...providers })) as Workspace;
    expect(ws.repos).toEqual([]);
  });
});

describe("update, archive, restore", () => {
  beforeEach(async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] }, ...providers });
  });

  it("updates changed fields only, and sets and clears a check", async () => {
    await run("workspace.update", { workspace: "pebble", memory: ["use pnpm"], worker_provider: "codex", checks: { "you/pebble-api": "npm test" } });
    expect(getWs("pebble")).toMatchObject({ memory: ["use pnpm"], worker_provider: "codex", agent_provider: "deepseek" });
    expect(getWs("pebble")!.repos[0]!.check).toBe("npm test");
    await run("workspace.update", { workspace: "pebble", checks: { "you/pebble-api": null } });
    expect(getWs("pebble")!.repos[0]!.check).toBeNull();
    expect(getWs("pebble")!.memory).toEqual(["use pnpm"]);
    await expect(run("workspace.update", { workspace: "pebble", checks: { "you/nope": "x" } })).rejects.toThrow(/unknown repo/);

    // Worker models: merged per CLI, null clears one, a bad id is refused.
    await run("workspace.update", { workspace: "pebble", worker_models: { codex: "gpt-5.6-terra", "claude-code": "opus" } });
    expect(getWs("pebble")?.worker_models).toEqual({ codex: "gpt-5.6-terra", "claude-code": "opus" });
    await run("workspace.update", { workspace: "pebble", worker_models: { codex: null } });
    expect(getWs("pebble")?.worker_models).toEqual({ "claude-code": "opus" });
    await expect(run("workspace.update", { workspace: "pebble", worker_models: { antigravity: "--help" } })).rejects.toThrow(/bad model id/);
    await run("workspace.update", { workspace: "pebble", worker_models: { "claude-code": null } });
    expect(getWs("pebble")?.worker_models).toBeUndefined();
  });

  it("archive calls the workers hook, restore flips back", async () => {
    await run("workspace.archive", { workspace: "pebble", workers: "stop" });
    expect(stopped).toEqual(["pebble"]);
    expect(getWs("pebble")!.archived).toBe(true);
    await run("workspace.restore", { workspace: "pebble" });
    expect(getWs("pebble")!.archived).toBe(false);
    await run("workspace.archive", { workspace: "pebble", workers: "finish" });
    expect(finished).toEqual(["pebble"]);
  });

  it("a duplicate command id does nothing twice", async () => {
    await run("workspace.archive", { workspace: "pebble", workers: "stop" }, "same");
    await run("workspace.archive", { workspace: "pebble", workers: "stop" }, "same");
    expect(getWs("pebble")!.archived).toBe(true);
  });
});

describe("repo.add and repo.remove", () => {
  beforeEach(async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] }, ...providers });
  });

  it("adds a clone and logs a user_action", async () => {
    await run("repo.add", { workspace: "pebble", repo: "you/pebble-web" });
    expect(getWs("pebble")!.repos.map((r) => r.id)).toEqual(["you/pebble-api", "you/pebble-web"]);
    expect(h.store.readEvents("agent:pebble").at(-1)).toMatchObject({ type: "user_action", action: "add_repo", repo: "you/pebble-web", source: "ios" });
    await expect(run("repo.add", { workspace: "pebble", repo: "you/pebble-web" })).rejects.toThrow(/already/);
  });

  it("removes a clean repo and its checkout, and logs it", async () => {
    await run("repo.add", { workspace: "pebble", repo: "you/pebble-web" });
    const path = join(root, "pebble", "pebble-web");
    const res = (await run("repo.remove", { workspace: "pebble", repo: "you/pebble-web" })) as { checkout_deleted: boolean };
    expect(res.checkout_deleted).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(getWs("pebble")!.repos.map((r) => r.id)).toEqual(["you/pebble-api"]);
    expect(h.store.readEvents("agent:pebble").at(-1)).toMatchObject({ action: "remove_repo", repo: "you/pebble-web" });
  });

  it("keeps the checkout when it holds unpushed work, and re-add reuses it", async () => {
    const path = join(root, "pebble", "pebble-api");
    commitFile(path, "x.txt", "local only");
    const res = (await run("repo.remove", { workspace: "pebble", repo: "you/pebble-api" })) as { checkout_deleted: boolean };
    expect(res.checkout_deleted).toBe(false);
    expect(existsSync(join(path, "x.txt"))).toBe(true);
    await run("repo.add", { workspace: "pebble", repo: "you/pebble-api" });
    expect(getWs("pebble")!.repos).toHaveLength(1);
  });
});

describe("workspace.delete", () => {
  const folder = () => join(root, "pebble");
  const repoPath = () => join(folder(), "pebble-api");
  beforeEach(async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] }, ...providers });
    h.store.upsert("tasks", "7", { id: 7, workspace: "pebble" }, "pebble");
    h.store.upsert("prs", "9", { id: 9, workspace: "pebble" }, "pebble");
  });

  it("deletes a clean workspace: folder, rows, tasks, prs", async () => {
    const res = await run("workspace.delete", { workspace: "pebble" });
    expect(res).toEqual({ deleted: true });
    expect(existsSync(folder())).toBe(false);
    expect(getWs("pebble")).toBeUndefined();
    expect(h.store.list("repos", "pebble")).toEqual([]);
    expect(h.store.list("tasks", "pebble")).toEqual([]);
    expect(h.store.list("prs", "pebble")).toEqual([]);
    expect(h.states.at(-1)).toMatchObject({ entity: "workspace", id: "pebble", value: null });
  });

  const blockedOf = async () =>
    (await run("workspace.delete", { workspace: "pebble" })) as { deleted: boolean; blocked: Record<string, unknown>[] };

  it("unpushed commits block without force", async () => {
    commitFile(repoPath(), "a.txt", "a");
    const res = await blockedOf();
    expect(res.deleted).toBe(false);
    expect(res.blocked[0]).toMatchObject({ repo: "you/pebble-api", unpushed_commits: 1, uncommitted_changes: false });
    expect(existsSync(folder())).toBe(true);
    expect(getWs("pebble")).toBeDefined();
  });

  it("uncommitted changes block without force", async () => {
    writeFileSync(join(repoPath(), "wip.txt"), "wip");
    const res = await blockedOf();
    expect(res.deleted).toBe(false);
    expect(res.blocked[0]).toMatchObject({ unpushed_commits: 0, uncommitted_changes: true });
    expect(existsSync(folder())).toBe(true);
  });

  it("a stash blocks", async () => {
    writeFileSync(join(repoPath(), "README.md"), "changed");
    sh(repoPath(), "stash");
    const res = await blockedOf();
    expect(res.blocked[0]).toMatchObject({ stashes: 1, uncommitted_changes: false });
    expect(existsSync(folder())).toBe(true);
  });

  it("commits on a detached HEAD block", async () => {
    sh(repoPath(), "checkout", "--detach");
    commitFile(repoPath(), "d.txt", "d");
    const res = await blockedOf();
    expect(res.blocked[0]).toMatchObject({ detached_commits: 1 });
  });

  it("a gitignored file on disk blocks", async () => {
    writeFileSync(join(repoPath(), ".git", "info", "exclude"), "secret.env\n");
    writeFileSync(join(repoPath(), "secret.env"), "KEY=1");
    const res = await blockedOf();
    expect(res.blocked[0]).toMatchObject({ ignored_files: true, uncommitted_changes: false, unpushed_commits: 0 });
    expect(existsSync(join(repoPath(), "secret.env"))).toBe(true);
  });

  it("ignored build output and dependencies do not block", async () => {
    writeFileSync(join(repoPath(), ".git", "info", "exclude"), "node_modules/\ndist/\n");
    mkdirSync(join(repoPath(), "node_modules", "x"), { recursive: true });
    writeFileSync(join(repoPath(), "node_modules", "x", "i.js"), "1");
    const res = await blockedOf();
    expect(res.blocked ?? []).toEqual([]);
  });

  it("a missing folder on delete is fine (idempotent)", async () => {
    rmSync(folder(), { recursive: true });
    expect(await run("workspace.delete", { workspace: "pebble" })).toEqual({ deleted: true });
    expect(getWs("pebble")).toBeUndefined();
  });

  it("an open worktree blocks, and force deletes anyway", async () => {
    sh(repoPath(), "worktree", "add", "-b", "task/1-x", join(folder(), ".worktrees", "task-1"));
    const res = (await run("workspace.delete", { workspace: "pebble" })) as { deleted: boolean; blocked: { open_worktrees: string[] }[] };
    expect(res.deleted).toBe(false);
    expect(res.blocked[0]!.open_worktrees).toHaveLength(1);
    expect(existsSync(folder())).toBe(true);
    const forced = await run("workspace.delete", { workspace: "pebble", force: true });
    expect(forced).toEqual({ deleted: true });
    expect(existsSync(folder())).toBe(false);
    expect(getWs("pebble")).toBeUndefined();
  });
});
