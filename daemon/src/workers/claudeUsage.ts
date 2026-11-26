// Claude Code's plan windows without a model call: `claude -p /usage` prints the subscription's session and weekly
// use as text ("Current session: 75% used · resets Nov 26 at 1am (America/Chicago)"). Read every 10 minutes with
// the other limits, so usage shows even when no worker runs (agents off).

import { tmpdir } from "node:os";
import type { PlanLimit, PlanLimitWindow } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Minutes east of UTC for `zone` at instant `t`. */
function zoneOffset(t: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(t));
  const n = (k: string) => Number(parts.find((p) => p.type === k)?.value);
  return (Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute")) - Math.floor(t / 60_000) * 60_000) / 60_000;
}

/** "Nov 26 at 1am (America/Chicago)" or "Dec 1 at 4:30pm (…)" → ISO, the next such time after `now`. */
export function parseReset(text: string, now: Date): string | undefined {
  const m = /([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([^)]+)\)/i.exec(text);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[1]!.toLowerCase());
  if (month < 0) return undefined;
  let hour = Number(m[4]) % 12;
  if (m[6]!.toLowerCase() === "pm") hour += 12;
  const zone = m[7]!.trim();
  const at = (year: number) => {
    const wall = Date.UTC(year, month, Number(m[2]), hour, Number(m[5] ?? 0));
    try {
      return wall - zoneOffset(wall, zone) * 60_000;
    } catch {
      return Number.NaN;
    }
  };
  let t = at(m[3] ? Number(m[3]) : now.getUTCFullYear());
  if (Number.isNaN(t)) return undefined;
  if (!m[3] && t < now.getTime() - 86_400_000) t = at(now.getUTCFullYear() + 1);
  return new Date(t).toISOString();
}

/** The `/usage` text → the session (5h) and all-models weekly windows. Other lines are ignored. */
export function parseClaudeUsage(text: string, now: Date): PlanLimitWindow[] {
  const out: PlanLimitWindow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*Current (session|week \(all models\)):\s*(\d{1,3})% used(?:\s*·\s*resets\s+(.+))?$/i.exec(line);
    if (!m) continue;
    const resets = m[3] ? parseReset(m[3], now) : undefined;
    out.push({ window: m[1]!.toLowerCase() === "session" ? "5h" : "weekly", used: Number(m[2]) / 100, resets_at: resets ?? now.toISOString() });
  }
  return out;
}

/** A limit reader for Claude Code that runs `claude -p /usage` in a temp folder. Empty when signed out or on an API key. */
export function claudeUsageReader(run: Runner, now: () => Date, env?: () => NodeJS.ProcessEnv | undefined): { provider: "claude-code"; read(): Promise<PlanLimit[]> } {
  return {
    provider: "claude-code",
    async read() {
      const e = env?.();
      const r = await run.run("claude", ["-p", "/usage"], { cwd: tmpdir(), timeoutMs: 40_000, ...(e ? { env: e } : {}) });
      if (r.code !== 0) return [];
      const windows = parseClaudeUsage(r.stdout, now());
      return windows.length ? [{ provider: "claude-code", windows, read_at: now().toISOString() }] : [];
    },
  };
}
