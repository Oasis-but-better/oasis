import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Workspace } from "../contract/index.ts";
import { GitHub } from "../github/gh.ts";
import { commitFile, exec, fakeGh, harness, makeRemote, sh, tmp, type FakeGh, type Harness } from "../github/testkit.ts";
import { createWorkspaceHandlers } from "./handlers.ts";
import type { HostsControl } from "./hostsControl.ts";
import { defaultRoot, WorkspaceManager } from "./manager.ts";

let base: string;
let root: string;
let h: Harness;
let gh: FakeGh;
let handlers: ReturnType<typeof createWorkspaceHandlers>;

const run = (cmd: string, args: unknown, id?: string) => {
  const handler = handlers.find((x) => x.cmd === cmd);
  if (!handler) throw new Error(`no handler ${cmd}`);
  return exec(h, handler as never, args, id);
};
const getWs = (id: string) => h.store.get<Workspace>("workspaces", id);

beforeEach(() => {
  base = tmp();
  root = join(base, "Workspaces");
  h = harness();
  gh = fakeGh(base);
  gh.remotes.set("you/pebble-api", makeRemote(base, "pebble-api"));
  gh.remotes.set("you/pebble-web", makeRemote(base, "pebble-web"));
  handlers = createWorkspaceHandlers({ manager: new WorkspaceManager(new GitHub(gh.run), root, base) });
});
afterEach(() => h.close());

describe("defaultRoot", () => {
  it("uses ~/Workspaces for new installs and keeps ~/Oasis when already present", () => {
    const freshHome = join(base, "fresh-home");
    mkdirSync(freshHome, { recursive: true });
    expect(defaultRoot(freshHome, join(freshHome, ".oasis"))).toBe(join(freshHome, "Workspaces"));

    const existingHome = join(base, "old-home");
    mkdirSync(join(existingHome, "Oasis"), { recursive: true });
    expect(defaultRoot(existingHome, join(existingHome, ".oasis"))).toBe(join(existingHome, "Oasis"));

    mkdirSync(join(existingHome, "Workspaces"), { recursive: true });
    expect(defaultRoot(existingHome, join(existingHome, ".oasis"))).toBe(join(existingHome, "Workspaces"));
  });
});

describe("workspace.create", () => {
  it("clones github repos under the root and stores state", async () => {
    const ws = (await run("workspace.create", {
      name: "Pebble", source: { kind: "github", repos: ["you/pebble-api", "you/pebble-web"] },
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
      run("workspace.create", { name: "Bad", source: { kind: "github", repos: ["you/pebble-api", "you/missing"] } }),
    ).rejects.toThrow();
    expect(existsSync(join(root, "bad"))).toBe(false);
    expect(getWs("bad")).toBeUndefined();
  });

  it("rejects a duplicate name and a bad repo slug", async () => {
    const args = { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] } };
    await run("workspace.create", args);
    await expect(run("workspace.create", args)).rejects.toThrow(/already exists/);
    await expect(
      run("workspace.create", { name: "x", source: { kind: "github", repos: ["../evil"] } }),
    ).rejects.toThrow(/owner\/name/);
  });

  it("creates a new private or public repo", async () => {
    const ws = (await run("workspace.create", { name: "Fresh", source: { kind: "new", repo: "fresh-app" } })) as Workspace;
    expect(gh.calls.some((c) => c === "repo create fresh-app --private --clone")).toBe(true);
    expect(ws.repos[0]).toMatchObject({ id: "me/fresh-app", path: join(root, "fresh", "fresh-app") });

    const pub = (await run("workspace.create", { name: "Pub", source: { kind: "new", repo: "pub-app", private: false } })) as Workspace;
    expect(gh.calls.some((c) => c === "repo create pub-app --public --clone")).toBe(true);
    expect(pub.repos[0]).toMatchObject({ id: "me/pub-app" });
  });

  it("uses an existing folder in place and finds repos in it", async () => {
    const ext = join(base, "mine");
    mkdirSync(join(ext, "svc"), { recursive: true });
    sh(join(ext, "svc"), "init", "-b", "main");
    const ws = (await run("workspace.create", { name: "Mine", source: { kind: "folder", path: ext } })) as Workspace;
    expect(ws.folder).toBe(ext);
    expect(ws.repos.map((r) => r.id)).toEqual(["local/svc"]);
    await run("workspace.delete", { workspace: "mine" });
    expect(existsSync(ext)).toBe(true);
    expect(getWs("mine")).toBeUndefined();
  });

  it("local work in a folder source does not block delete: its files are never touched", async () => {
    const ext = join(base, "busy");
    mkdirSync(ext);
    sh(ext, "init", "-b", "main");
    writeFileSync(join(ext, "wip.txt"), "wip");
    await run("workspace.create", { name: "Busy", source: { kind: "folder", path: ext } });
    expect(await run("workspace.delete", { workspace: "busy" })).toEqual({ deleted: true });
    expect(existsSync(join(ext, "wip.txt"))).toBe(true);
    expect(getWs("busy")).toBeUndefined();
  });

  it("refuses a folder source at or inside the root, and bad repo names", async () => {
    mkdirSync(join(root, "inside"), { recursive: true });
    await expect(run("workspace.create", { name: "In", source: { kind: "folder", path: join(root, "inside") } })).rejects.toThrow(/inside the workspace root/);
    await expect(run("workspace.create", { name: "Root", source: { kind: "folder", path: root } })).rejects.toThrow(/inside the workspace root/);
    for (const bad of ["./x", "x/.", "a/..", "-a/b", "a/-b", ".a/b", "a/.b"]) {
      await expect(run("workspace.create", { name: "x", source: { kind: "github", repos: [bad] } })).rejects.toThrow(/owner\/name/);
    }
    for (const bad of ["..", ".", "-x", ".hidden", "a/.."]) {
      await expect(run("workspace.create", { name: "y", source: { kind: "new", repo: bad } })).rejects.toThrow(/bad repo name/);
    }
  });

  it("never deletes a workspace folder not marked managed", async () => {
    const ext = join(base, "ext2");
    mkdirSync(ext);
    h.store.upsert("workspaces", "legacy", { id: "legacy", name: "legacy", folder: ext, repos: [], archived: false }, "legacy");
    await run("workspace.delete", { workspace: "legacy", force: true });
    expect(existsSync(ext)).toBe(true);
    expect(getWs("legacy")).toBeUndefined();
  });

  it("marks cloned workspaces managed and folder sources not", async () => {
    const ws = (await run("workspace.create", { name: "P", source: { kind: "github", repos: ["you/pebble-api"] } })) as Workspace;
    expect(ws.managed).toBe(true);
    const ext = join(base, "ext3");
    mkdirSync(ext);
    const w2 = (await run("workspace.create", { name: "E", source: { kind: "folder", path: ext } })) as Workspace;
    expect(w2.managed).toBe(false);
  });

  it("an empty folder has no repos", async () => {
    const ext = join(base, "empty");
    mkdirSync(ext);
    const ws = (await run("workspace.create", { name: "Empty", source: { kind: "folder", path: ext } })) as Workspace;
    expect(ws.repos).toEqual([]);
  });
});

describe("update, archive, restore", () => {
  beforeEach(async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] } });
  });

  it("updates name and checks cleanly", async () => {
    await run("workspace.update", { workspace: "pebble", name: "Pebble Core", checks: { "you/pebble-api": "npm test" } });
    expect(getWs("pebble")?.name).toBe("Pebble Core");
    expect(getWs("pebble")!.repos[0]!.check).toBe("npm test");
    await run("workspace.update", { workspace: "pebble", checks: { "you/pebble-api": null } });
    expect(getWs("pebble")!.repos[0]!.check).toBeNull();
    await expect(run("workspace.update", { workspace: "pebble", checks: { "you/nope": "x" } })).rejects.toThrow(/unknown repo/);
  });

  it("archive and restore flip the flag idempotently", async () => {
    await run("workspace.archive", { workspace: "pebble" });
    expect(getWs("pebble")!.archived).toBe(true);
    await run("workspace.restore", { workspace: "pebble" });
    expect(getWs("pebble")!.archived).toBe(false);
    await run("workspace.archive", { workspace: "pebble" }, "same");
    await run("workspace.archive", { workspace: "pebble" }, "same");
    expect(getWs("pebble")!.archived).toBe(true);
  });
});

describe("repo.add and repo.remove", () => {
  beforeEach(async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] } });
  });

  it("adds a clone and rejects duplicates", async () => {
    await run("repo.add", { workspace: "pebble", repo: "you/pebble-web" });
    expect(getWs("pebble")!.repos.map((r) => r.id)).toEqual(["you/pebble-api", "you/pebble-web"]);
    await expect(run("repo.add", { workspace: "pebble", repo: "you/pebble-web" })).rejects.toThrow(/already/);
  });

  it("removes a clean repo and its checkout", async () => {
    await run("repo.add", { workspace: "pebble", repo: "you/pebble-web" });
    const path = join(root, "pebble", "pebble-web");
    const res = (await run("repo.remove", { workspace: "pebble", repo: "you/pebble-web" })) as { checkout_deleted: boolean };
    expect(res.checkout_deleted).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(getWs("pebble")!.repos.map((r) => r.id)).toEqual(["you/pebble-api"]);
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

describe("cloneRepo after a fork", () => {
  it("treats a checkout whose upstream is the slug as the same repo", async () => {
    const mgr = new WorkspaceManager(new GitHub(gh.run), root, base);
    const folder = join(root, "forky");
    mkdirSync(folder, { recursive: true });
    const first = await mgr.cloneRepo("forky", folder, "you/pebble-web");
    // What `gh repo fork --clone` leaves: origin is the fork, upstream is the repo asked for.
    sh(first.path, "remote", "set-url", "origin", "https://github.com/me/pebble-web.git");
    sh(first.path, "remote", "add", "upstream", "https://github.com/you/pebble-web.git");
    const again = await mgr.cloneRepo("forky", folder, "you/pebble-web");
    expect(again.path).toBe(first.path);
    // An unrelated checkout of that name is still refused.
    sh(first.path, "remote", "set-url", "upstream", "https://github.com/other/pebble-web.git");
    await expect(mgr.cloneRepo("forky", folder, "you/pebble-web")).rejects.toThrow(/already exists/);
  });
});

describe("workspace.delete", () => {
  const folder = () => join(root, "pebble");
  const repoPath = () => join(folder(), "pebble-api");
  beforeEach(async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] } });
  });

  it("deletes a clean workspace: folder and repo rows", async () => {
    const res = await run("workspace.delete", { workspace: "pebble" });
    expect(res).toEqual({ deleted: true });
    expect(existsSync(folder())).toBe(false);
    expect(existsSync(join(base, ".Trash", "pebble", "pebble-api", "README.md"))).toBe(true);
    expect(getWs("pebble")).toBeUndefined();
    expect(h.store.list("repos", "pebble")).toEqual([]);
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

describe("hosts", () => {
  let calls: string[];
  beforeEach(() => {
    calls = [];
    const hosts: HostsControl = {
      setServing: async (which, on) => void calls.push(`serving ${which}=${on}`),
      syncWorkspace: async (ws, serving) => {
        calls.push(`sync ${ws.id} claude=${serving.claude} agy=${serving.agy} repos=${ws.repos.length}`);
      },
      removeWorkspace: async (ws) => void calls.push(`remove ${ws.id}`),
      openSession: async (ws, harness, serving) => {
        calls.push(`open ${ws.id} ${harness} claude=${serving.claude} agy=${serving.agy}`);
        return { url: "https://claude.ai/code?environment=env_1", harness, folder: ws.folder };
      },
      status: async () => ({ workspaces: {}, machine: { claude: { on: false, running: 0, total: 0 }, agy: { on: false, running: false } } }),
    };
    handlers = createWorkspaceHandlers({ manager: new WorkspaceManager(new GitHub(gh.run), root, base), hosts });
  });

  const setServingFlags = (claude: boolean, agy: boolean) => {
    h.store.runCommand(`set-serving-${Math.random()}`, (tx) => {
      tx.upsert("settings", "global", { serve_claude: claude, serve_agy: agy });
    });
  };

  it("create syncs hosts when serving is on, and accepts-and-ignores deprecated hosts arg", async () => {
    setServingFlags(true, true);
    const ws = (await run("workspace.create", { name: "Pebble", source: { kind: "github", repos: ["you/pebble-api"] }, hosts: { claude: false, agy: false } })) as Workspace;
    expect(calls).toEqual(["sync pebble claude=true agy=true repos=1"]);
    expect(ws.hosts).toBeUndefined();
    expect(getWs("pebble")!.hosts).toBeUndefined();
  });

  it("create skips sync when serving is off", async () => {
    setServingFlags(false, false);
    await run("workspace.create", { name: "Plain", source: { kind: "empty" }, hosts: { claude: true } });
    expect(calls).toEqual([]);
  });

  it("update accepts-and-ignores hosts and still validates name and checks", async () => {
    await run("workspace.create", { name: "Pebble", source: { kind: "empty" } });
    await run("workspace.update", { workspace: "pebble", hosts: { claude: true } });
    expect(getWs("pebble")!.hosts).toBeUndefined();
    await expect(run("workspace.update", { workspace: "pebble", name: "  ", hosts: { claude: true } })).rejects.toThrow("cannot be empty");
    await expect(run("workspace.update", { workspace: "pebble", checks: { nope: null } })).rejects.toThrow("unknown repo");
  });

  it("archive and delete remove the workspace host, restore syncs it back", async () => {
    setServingFlags(true, false);
    await run("workspace.create", { name: "Pebble", source: { kind: "empty" } });
    calls.length = 0;
    await run("workspace.archive", { workspace: "pebble" });
    expect(calls).toEqual(["remove pebble"]);
    await run("workspace.restore", { workspace: "pebble" });
    expect(calls).toEqual(["remove pebble", "sync pebble claude=true agy=false repos=0"]);
    calls.length = 0;
    await run("workspace.delete", { workspace: "pebble" });
    expect(calls).toEqual(["remove pebble"]);
  });

  it("repo.add and repo.remove re-sync the Claude host when serve_claude is on", async () => {
    setServingFlags(true, false);
    await run("workspace.create", { name: "Pebble", source: { kind: "empty" } });
    calls.length = 0;
    await run("repo.add", { workspace: "pebble", repo: "you/pebble-api" });
    expect(calls).toEqual(["sync pebble claude=true agy=false repos=1"]);
    calls.length = 0;
    await run("repo.remove", { workspace: "pebble", repo: "you/pebble-api" });
    expect(calls).toEqual(["sync pebble claude=true agy=false repos=0"]);
  });

  it("workspace.open_session passes workspace and serving flags to hosts.openSession", async () => {
    setServingFlags(true, false);
    await run("workspace.create", { name: "Pebble", source: { kind: "empty" } });
    calls.length = 0;
    const res = await run("workspace.open_session", { workspace: "pebble", harness: "claude" });
    expect(calls).toEqual(["open pebble claude claude=true agy=false"]);
    expect(res).toMatchObject({ url: "https://claude.ai/code?environment=env_1", harness: "claude" });
  });
});
