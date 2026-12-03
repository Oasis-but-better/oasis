import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Repo, Workspace } from "../contract/index.ts";
import { harness, tmp, type Harness } from "../github/testkit.ts";
import { healMovedWorkspaces } from "./heal.ts";
import { repoKey } from "./handlers.ts";

let base: string;
let root: string;
let h: Harness;
let logs: string[];

const repo = (ws: string, folder: string, name: string): Repo => ({
  id: `you/${name}`, workspace: ws, path: join(folder, name), check: null, default_branch: "main",
});
const put = (id: string, folder: string, managed: boolean | undefined, repoNames: string[] = ["api"]): Workspace => {
  const ws: Workspace = { id, name: id, folder, repos: repoNames.map((n) => repo(id, folder, n)), archived: false, managed };
  h.store.upsert("workspaces", id, ws, id);
  for (const r of ws.repos) h.store.upsert("repos", repoKey(id, r.id), r, id);
  return ws;
};

beforeEach(() => {
  base = tmp();
  root = join(base, "Workspaces");
  mkdirSync(root, { recursive: true });
  h = harness();
  logs = [];
});
afterEach(() => h.close());

describe("healMovedWorkspaces", () => {
  it("re-points a managed workspace whose folder moved into the Workspace Home", () => {
    const old = join(base, "Oasis", "pebble");
    put("pebble", old, true, ["api", "web"]);
    mkdirSync(join(root, "pebble", "api"), { recursive: true });

    const healed = healMovedWorkspaces(h.store, h.bus, root, (l) => logs.push(l));

    expect(healed).toEqual(["pebble"]);
    const ws = h.store.get<Workspace>("workspaces", "pebble")!;
    expect(ws.folder).toBe(join(root, "pebble"));
    expect(ws.repos.map((r) => r.path)).toEqual([join(root, "pebble", "api"), join(root, "pebble", "web")]);
    expect(h.store.get<Repo>("repos", repoKey("pebble", "you/web"))!.path).toBe(join(root, "pebble", "web"));
    expect(h.states.at(-1)).toMatchObject({ entity: "workspace", id: "pebble" });
    expect(logs).toEqual([`healed workspace pebble: ${old} -> ${join(root, "pebble")}`]);
  });

  it("falls back to the workspace id when the old folder name differs", () => {
    put("pebble", join(base, "Oasis", "old-name"), true);
    mkdirSync(join(root, "pebble"), { recursive: true });
    healMovedWorkspaces(h.store, h.bus, root, () => {});
    expect(h.store.get<Workspace>("workspaces", "pebble")!.folder).toBe(join(root, "pebble"));
  });

  it("leaves unmanaged workspaces, existing folders and workspaces with no candidate alone", () => {
    put("a", join(base, "gone", "a"), false);
    mkdirSync(join(root, "a"), { recursive: true });
    const present = join(base, "present");
    mkdirSync(present);
    put("b", present, true);
    mkdirSync(join(root, "b"), { recursive: true });
    put("c", join(base, "gone", "c"), true);

    expect(healMovedWorkspaces(h.store, h.bus, root, (l) => logs.push(l))).toEqual([]);
    expect(h.store.get<Workspace>("workspaces", "a")!.folder).toBe(join(base, "gone", "a"));
    expect(h.store.get<Workspace>("workspaces", "b")!.folder).toBe(present);
    expect(h.store.get<Workspace>("workspaces", "c")!.folder).toBe(join(base, "gone", "c"));
    expect(logs).toEqual([]);
  });
});
