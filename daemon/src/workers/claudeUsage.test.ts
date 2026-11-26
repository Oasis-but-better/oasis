import { describe, expect, it } from "vitest";
import { claudeUsageReader, parseClaudeUsage, parseReset } from "./claudeUsage.ts";

const TEXT = `You are currently using your subscription to power your Claude Code usage

Current session: 75% used · resets Nov 26 at 1am (America/Chicago)
Current week (all models): 48% used · resets Dec 1 at 4pm (America/Chicago)
Current week (Sonnet only): 3% used · resets Dec 1 at 4pm (America/Chicago)
`;
const now = new Date("2026-11-26T04:30:00Z");

describe("claude /usage", () => {
  it("reads the session and weekly windows with their reset times", () => {
    expect(parseClaudeUsage(TEXT, now)).toEqual([
      { window: "5h", used: 0.75, resets_at: "2026-11-26T07:00:00.000Z" },
      { window: "weekly", used: 0.48, resets_at: "2026-12-01T22:00:00.000Z" },
    ]);
  });

  it("rolls a reset in early January into the next year and reads minutes", () => {
    expect(parseReset("Jan 2 at 9:30am (UTC)", new Date("2026-12-30T00:00:00Z"))).toBe("2027-01-02T09:30:00.000Z");
  });

  it("returns nothing when signed out or the text has no windows", async () => {
    expect(parseClaudeUsage("Not logged in", now)).toEqual([]);
    const r = claudeUsageReader({ run: async () => ({ code: 1, stdout: "", stderr: "" }) }, () => now);
    expect(await r.read()).toEqual([]);
    const ok = claudeUsageReader({ run: async () => ({ code: 0, stdout: TEXT, stderr: "" }) }, () => now);
    expect((await ok.read())[0]).toMatchObject({ provider: "claude-code", windows: [{ window: "5h" }, { window: "weekly" }] });
  });
});
