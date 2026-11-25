import { describe, expect, it } from "vitest";
import type { PlanLimit } from "../contract/index.ts";
import { hasHeadroom, nextReset, pickNext } from "./scheduler.ts";

const now = new Date("2026-11-21T12:00:00Z");
const lim = (provider: PlanLimit["provider"], used: number, resets = "2026-11-21T15:00:00Z"): PlanLimit => ({
  provider, windows: [{ window: "5h", used, resets_at: resets }], read_at: now.toISOString(),
});

describe("scheduler", () => {
  it("queues a provider whose window is at 95% or more, until it resets", () => {
    expect(hasHeadroom([lim("codex", 0.94)], "codex", now)).toBe(true);
    expect(hasHeadroom([lim("codex", 0.95)], "codex", now)).toBe(false);
    expect(hasHeadroom([lim("codex", 0.99, "2026-11-21T11:00:00Z")], "codex", now)).toBe(true);
    expect(hasHeadroom([lim("codex", 0.99)], "claude-code", now)).toBe(true);
    expect(nextReset([lim("codex", 0.99)], "codex", now)?.toISOString()).toBe("2026-11-21T15:00:00.000Z");
    expect(nextReset([lim("codex", 0.5)], "codex", now)).toBeNull();
  });

  it("hands out free slots first-in first-out and skips providers without headroom", () => {
    const q = [
      { task: 1, provider: "codex" as const }, { task: 2, provider: "claude-code" as const },
      { task: 3, provider: "claude-code" as const }, { task: 4, provider: "claude-code" as const },
    ];
    expect(pickNext(q, 0, 3, [lim("codex", 0.99)], now).map((x) => x.task)).toEqual([2, 3, 4]);
    expect(pickNext(q, 2, 3, [], now).map((x) => x.task)).toEqual([1]);
    expect(pickNext(q, 3, 3, [], now)).toEqual([]);
  });
});

describe("LimitBook", () => {
  it("drops an Antigravity group the reader no longer reports", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Store } = await import("../store/index.ts");
    const { LimitBook } = await import("./scheduler.ts");
    const dir = mkdtempSync(join(tmpdir(), "limits-"));
    const store = new Store({ dataDir: dir });
    try {
      const g = (group: string): PlanLimit => ({ provider: "antigravity", group, windows: [{ window: "5h", used: 0.1, resets_at: now.toISOString() }], read_at: now.toISOString() });
      const book = new LimitBook(store, [{ provider: "antigravity", read: async () => [g("Gemini Models")] }], () => undefined);
      book.put([g("Claude and GPT models")]);
      await book.refresh("antigravity");
      expect(book.all().map((l) => l.group)).toEqual(["Gemini Models"]);
    } finally {
      store.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stamps the signed-in account and forgets rows from another account", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { Store } = await import("../store/index.ts");
    const { LimitBook } = await import("./scheduler.ts");
    const dir = mkdtempSync(join(tmpdir(), "limits-"));
    const store = new Store({ dataDir: dir });
    try {
      let account: string | undefined;
      const forgot: string[] = [];
      const row = (used: number): PlanLimit => ({ provider: "claude-code", windows: [{ window: "weekly", used, resets_at: now.toISOString() }], read_at: now.toISOString() });
      const book = new LimitBook(store, [], () => undefined, { of: () => account, forget: (id) => forgot.push(id) });
      book.put([row(0.99)]); // read before the CLI reported an email
      account = "new@example.com";
      book.forgetOtherAccounts("claude-code", "new@example.com");
      expect(book.all()).toEqual([]);
      expect(forgot).toEqual(["claude-code"]);
      book.put([row(0.2)]);
      expect(book.all()[0]?.account).toBe("new@example.com");
      book.forgetOtherAccounts("claude-code", "new@example.com");
      expect(book.all().map((l) => l.windows[0]?.used)).toEqual([0.2]);
    } finally {
      store.close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
