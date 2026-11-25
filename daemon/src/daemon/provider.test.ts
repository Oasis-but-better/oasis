import { describe, expect, it } from "vitest";
import { piAiProviders, claudeLimitsFromHeaders } from "./provider.ts";
import { createClaudeProfile, parseClaudeProfile } from "./claudeProfile.ts";

describe("piAiProviders", () => {
  const resolve = piAiProviders();
  it("defaults deepseek to deepseek-flash", () => {
    expect(resolve("deepseek").model.id).toBe("deepseek-flash");
  });
  it("picks a named model and rejects an unknown one", () => {
    expect(resolve("deepseek", "deepseek-v4-pro").model.id).toBe("deepseek-v4-pro");
    expect(() => resolve("deepseek", "nope")).toThrow(/no model nope/);
    expect(() => resolve("no-such-provider")).toThrow(/no model for provider/);
  });
});

describe("claudeLimitsFromHeaders", () => {
  const now = new Date("2026-11-24T12:00:00Z");
  it("reads the 5h and weekly windows of a Claude plan", () => {
    expect(claudeLimitsFromHeaders({
      "anthropic-ratelimit-unified-5h-utilization": "0.42", "anthropic-ratelimit-unified-5h-reset": "1795300200",
      "anthropic-ratelimit-unified-7d-utilization": "0.6", "anthropic-ratelimit-unified-7d-reset": "1795838400",
    }, now)).toEqual({
      provider: "claude-code", read_at: now.toISOString(),
      windows: [
        { window: "5h", used: 0.42, resets_at: new Date(1795300200 * 1000).toISOString() },
        { window: "weekly", used: 0.6, resets_at: new Date(1795838400 * 1000).toISOString() },
      ],
    });
  });
  it("marks the representative window full when the status is rejected", () => {
    const l = claudeLimitsFromHeaders({
      "anthropic-ratelimit-unified-5h-utilization": "0.4", "anthropic-ratelimit-unified-5h-reset": "1795300200",
      "anthropic-ratelimit-unified-7d-utilization": "0.9", "anthropic-ratelimit-unified-7d-reset": "1795838400",
      "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-representative-claim": "seven_day",
    }, now);
    expect(l?.windows.map((w) => w.used)).toEqual([0.4, 1]);
  });
  it("is null for API-key responses without plan headers", () => {
    expect(claudeLimitsFromHeaders({ "content-type": "text/event-stream" }, now)).toBeNull();
  });
});

describe("claude profile", () => {
  it("maps organization type and rate-limit tier to a plan name", () => {
    const p = (organization_type: string, rate_limit_tier: string, email = "me@example.com") =>
      parseClaudeProfile({ account: { email }, organization: { organization_type, rate_limit_tier } });
    expect(p("claude_max", "default_claude_max_20x")).toEqual({ plan: "Max 20x", account: "me@example.com" });
    expect(p("claude_max", "default_claude_max_5x").plan).toBe("Max 5x");
    expect(p("claude_pro", "default_claude_pro").plan).toBe("Pro");
    expect(p("claude_team", "").plan).toBe("Team");
    expect(parseClaudeProfile({ account: { has_claude_max: true } })).toEqual({ plan: "Max" });
    expect(parseClaudeProfile(null)).toEqual({});
    expect(parseClaudeProfile({ account: { email: "a@b.c" } })).toEqual({ account: "a@b.c" });
  });

  const creds = (access: string | undefined) => ({
    read: async () => (access ? { type: "oauth" as const, access, refresh: "r", expires: 0 } : undefined),
  }) as never;
  const reply = (body: unknown, ok = true) => (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

  it("fetches with the bearer token and beta header, then caches for an hour per token", async () => {
    let calls = 0;
    let seen: RequestInit | undefined;
    const f = (async (_u: string, init: RequestInit) => {
      calls++;
      seen = init;
      return { ok: true, json: async () => ({ organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" } }) };
    }) as unknown as typeof fetch;
    let t = 0;
    const get = createClaudeProfile(creds("tok"), f, () => t);
    expect(await get()).toEqual({ plan: "Max 20x" });
    expect((seen?.headers as Record<string, string>)["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect((seen?.headers as Record<string, string>).authorization).toBe("Bearer tok");
    t = 59 * 60_000;
    await get();
    expect(calls).toBe(1);
    t = 61 * 60_000;
    await get();
    expect(calls).toBe(2);
  });

  it("returns nothing for API keys, failures and bad bodies", async () => {
    expect(await createClaudeProfile(creds(undefined), reply({}))()).toEqual({});
    expect(await createClaudeProfile(creds("t"), reply({}, false))()).toEqual({});
    expect(await createClaudeProfile(creds("t"), (async () => { throw new Error("offline"); }) as unknown as typeof fetch)()).toEqual({});
  });
});
