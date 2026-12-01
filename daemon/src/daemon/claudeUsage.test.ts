import { describe, expect, it } from "vitest";
import { agyUsageReader, claudeUsageReader, parseAgyUsage, parseClaudeUsage, parseCodexUsage, parseReset } from "./claudeUsage.ts";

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

describe("claude usage binary", () => {
  it("runs the program it is given (the bundled CLI), and `claude` by default", async () => {
    const ran: string[] = [];
    const run = { run: async (cmd: string) => (ran.push(cmd), { code: 0, stdout: TEXT, stderr: "" }) };
    await claudeUsageReader(run, () => now, undefined, async () => "/bundled/claude").read();
    await claudeUsageReader(run, () => now).read();
    expect(ran).toEqual(["/bundled/claude", "claude"]);
  });
});

describe("antigravity & codex usage", () => {
  it("parses grouped antigravity /usage JSON into PlanLimit rows", async () => {
    const json = JSON.stringify({
      status: "SUCCESS",
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { window: "weekly", remaining_fraction: 0.59, reset_time: "2026-12-03T14:46:24Z" },
                { window: "5h", remaining_fraction: 0.34, reset_time: "2026-11-27T00:46:24Z" },
              ],
            },
          ],
        },
      },
    });
    const rows = parseAgyUsage(json, now);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: "antigravity", group: "Gemini Models" });
    expect(rows[0]!.windows[0]!.used).toBeCloseTo(0.41);
    expect(rows[0]!.windows[1]!.used).toBeCloseTo(0.66);

    const reader = agyUsageReader({ run: async () => ({ code: 0, stdout: json, stderr: "" }) }, () => now);
    expect(await reader.read()).toHaveLength(1);
  });

  it("parses codex session rate_limits into PlanLimit", () => {
    const jsonl = JSON.stringify({
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 22, window_minutes: 43_200, resets_at: 1797868653 },
          plan_type: "free",
        },
      },
    });
    const res = parseCodexUsage(jsonl, now);
    expect(res).toMatchObject({
      provider: "codex",
      plan: "Free",
      windows: [{ window: "30d", used: 0.22 }],
    });
  });

  it("uses the log record's own timestamp as read_at, else now", () => {
    const rl = { primary: { used_percent: 22, window_minutes: 300, resets_at: 1797868653 } };
    const line = (extra: object) => JSON.stringify({ ...extra, type: "event_msg", payload: { type: "token_count", rate_limits: rl } });
    expect(parseCodexUsage(line({ timestamp: "2026-11-20T10:00:00.000Z" }), now)!.read_at).toBe("2026-11-20T10:00:00.000Z");
    expect(parseCodexUsage(line({}), now)!.read_at).toBe(now.toISOString());
    expect(parseCodexUsage(line({ timestamp: "garbage" }), now)!.read_at).toBe(now.toISOString());
  });
});
