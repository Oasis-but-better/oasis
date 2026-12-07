import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { Store } from "../store/index.ts";
import { buildSnapshot } from "./snapshot.ts";

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-snap-"));
  store = new Store({ dataDir: dir, clock: fixedClock() });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("removed providers & workspace_root", () => {
  it("drops removed providers from worker_homes and includes workspace_root", () => {
    store.upsert("settings", "global", { worker_homes: { gemini: "~/g", codex: "~/.codex", "claude-code": "~/.claude-work" } });
    const s = buildSnapshot(store, { id: "m", name: "m", model: "m", version: "1", workspace_root: "/Users/h/Workspaces" });
    expect(s.machine.workspace_root).toBe("/Users/h/Workspaces");
    expect(s.settings.worker_homes).toEqual({ "claude-code": "~/.claude-work" });
  });
});
