import { describe, expect, it } from "vitest";
import { piAiProviders, claudeLimitsFromHeaders } from "./provider.ts";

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
  it("is null for API-key responses without plan headers", () => {
    expect(claudeLimitsFromHeaders({ "content-type": "text/event-stream" }, now)).toBeNull();
  });
});
