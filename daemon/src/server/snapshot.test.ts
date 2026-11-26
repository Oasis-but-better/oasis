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

describe("removed provider (Gemini CLI)", () => {
  it("a stored gemini setting, limit and task is ignored, not a crash", () => {
    store.upsert("settings", "global", { worker_provider: "gemini", worker_models: { gemini: "x", kimi: "k" }, worker_homes: { gemini: "~/g" } });
    store.upsert("limits", "gemini", { provider: "gemini", windows: [], read_at: "2026-11-25T00:00:00Z" });
    store.upsert("limits", "kimi", { provider: "kimi", windows: [], read_at: "2026-11-25T00:00:00Z" });
    store.upsert("limits", "claude-code", { provider: "claude-code", windows: [], read_at: "2026-11-25T00:00:00Z" });
    store.upsert("tasks", "t1", { id: "t1", provider: "gemini" });
    store.upsert("tasks", "t2", { id: "t2", provider: "kimi" });
    const s = buildSnapshot(store, { id: "m", name: "m", model: "m", version: "1" });
    expect(s.settings.worker_provider).toBe("antigravity");
    expect(s.settings.worker_models).toEqual({ kimi: "k" });
    expect(s.settings.worker_homes).toEqual({});
    // Only turned-on vendors' limits go out (a turned-off vendor's old row stays stored).
    expect(s.plan_limits.map((l) => l.provider)).toEqual(["claude-code"]);
    expect(s.tasks.map((t) => t.id)).toEqual(["t2"]);
  });
});
