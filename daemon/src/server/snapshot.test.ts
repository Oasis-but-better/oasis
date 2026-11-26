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

describe("removed provider (Gemini CLI) & workspace_root", () => {
  it("filters inactive provider rows cleanly and includes workspace_root", () => {
    store.upsert("settings", "global", { worker_homes: { gemini: "~/g", codex: "~/.codex" } });
    store.upsert("limits", "gemini", { provider: "gemini", windows: [], read_at: "2026-11-25T00:00:00Z" });
    store.upsert("limits", "kimi", { provider: "kimi", windows: [], read_at: "2026-11-25T00:00:00Z" });
    store.upsert("limits", "claude-code", { provider: "claude-code", windows: [], read_at: "2026-11-25T00:00:00Z" });
    const s = buildSnapshot(store, { id: "m", name: "m", model: "m", version: "1", workspace_root: "/Users/h/Workspaces" });
    expect(s.machine.workspace_root).toBe("/Users/h/Workspaces");
    expect(s.settings.worker_homes).toEqual({ codex: "~/.codex" });
    expect(s.plan_limits.map((l) => l.provider)).toEqual(["claude-code"]);
  });
});
