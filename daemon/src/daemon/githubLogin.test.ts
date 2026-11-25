import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { fixedClock } from "../core/clock.ts";
import { createGithubLogin, LOGIN_TTL_MS } from "./githubLogin.ts";
import { AntigravityAdapter, spawnRunner } from "../workers/index.ts";
import { CODEX_EXEC_CAPS, workerCapabilities } from "../workers/capabilities.ts";

const fake = (r: RunResult) => {
  const calls: (readonly string[])[] = [];
  const runner: Runner = { async run(_c, args) { calls.push(args); return r; } };
  return { runner, calls };
};

describe("github login", () => {
  it("reads the login from gh api user and caches it for an hour", async () => {
    const clock = fixedClock();
    const { runner, calls } = fake({ code: 0, stdout: "octo-cat\n", stderr: "" });
    const g = createGithubLogin(runner, clock);
    expect(g.get()).toBeUndefined(); // first call starts the read
    await g.refresh();
    expect(calls[0]).toEqual(["api", "user", "--jq", ".login"]);
    expect(g.get()).toBe("octo-cat");
    expect(calls).toHaveLength(1); // the explicit refresh joined the read the first get() started
    clock.advance(LOGIN_TTL_MS - 1000);
    g.get();
    expect(calls).toHaveLength(1);
    clock.advance(2000);
    g.get();
    expect(calls).toHaveLength(2);
  });

  it("is absent when gh is missing or signed out", async () => {
    for (const r of [{ code: 127, stdout: "", stderr: "", notFound: true }, { code: 1, stdout: "", stderr: "not logged in" }, { code: 0, stdout: "<html>", stderr: "" }]) {
      const g = createGithubLogin(fake(r).runner, fixedClock());
      await g.refresh();
      expect(g.get()).toBeUndefined();
    }
  });
});

describe("snapshot github_login", () => {
  it("is in the snapshot when known and absent otherwise", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Store } = await import("../store/index.ts");
    const { buildSnapshot } = await import("../server/snapshot.ts");
    const dir = mkdtempSync(join(tmpdir(), "snap-"));
    const store = new Store({ dataDir: dir });
    try {
      const m = { id: "m", name: "M", model: "x", version: "0" };
      expect(buildSnapshot(store, m, undefined, undefined, undefined, [], "octo-cat").github_login).toBe("octo-cat");
      expect("github_login" in buildSnapshot(store, m)).toBe(false);
      // Capabilities always ride the snapshot; the lead's account only when known.
      const snap = buildSnapshot(store, m, undefined, undefined, undefined, [], undefined, undefined, undefined, { provider: "anthropic", plan: "Max 20x", email: "me@example.com" }, () => workerCapabilities({ codex: { capabilities: () => CODEX_EXEC_CAPS }, antigravity: new AntigravityAdapter({ run: spawnRunner, rawDir: dir }) }));
      expect(snap.worker_capabilities.codex).toMatchObject({ resume: true, model_choice: true, config_dir: true, approvals: false });
      expect(snap.worker_capabilities.antigravity).toMatchObject({ config_dir: false, approvals: true, steer: false, runtime: "acp" });
      expect(snap.worker_capabilities.kimi.runtime).toBe("none");
      expect(snap.lead_account).toEqual({ provider: "anthropic", plan: "Max 20x", email: "me@example.com" });
      expect("lead_account" in buildSnapshot(store, m)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
