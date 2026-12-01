// Usage/quota readers for supported CLIs: Claude Code, Antigravity, and Codex.
// Reads from CLI `/usage` outputs or local session telemetry without making model calls.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { PlanLimit, PlanLimitWindow } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const clamp01 = (n: number): number => Math.min(1, Math.max(0, n));

function zoneOffset(t: number, zone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(t));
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

/** Claude `/usage` text → the session (5h) and all-models weekly windows. */
export function parseClaudeUsage(text: string, now: Date): PlanLimitWindow[] {
  const out: PlanLimitWindow[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*Current (session|week \(all models\)):\s*(\d{1,3})% used(?:\s*·\s*resets\s+(.+))?$/i.exec(line);
    if (!m) continue;
    const resets = m[3] ? parseReset(m[3], now) : undefined;
    out.push({ window: m[1]!.toLowerCase() === "session" ? "5h" : "weekly", used: clamp01(Number(m[2]) / 100), resets_at: resets ?? now.toISOString() });
  }
  return out;
}

/** A limit reader for Claude Code that runs `claude -p /usage` in a temp folder. `bin`: the program to run (default `claude`). */
export function claudeUsageReader(run: Runner, now: () => Date, env?: () => NodeJS.ProcessEnv | undefined, bin?: () => Promise<string>): { provider: "claude-code"; read(): Promise<PlanLimit[]> } {
  return {
    provider: "claude-code",
    async read() {
      const e = env?.();
      const r = await run.run((await bin?.()) ?? "claude", ["-p", "/usage"], { cwd: tmpdir(), timeoutMs: 40_000, ...(e ? { env: e } : {}) });
      if (r.code !== 0) return [];
      const windows = parseClaudeUsage(r.stdout, now());
      return windows.length ? [{ provider: "claude-code", windows, read_at: now().toISOString() }] : [];
    },
  };
}

/** Antigravity `agy -p /usage --output-format json` → grouped quota rows. */
export function parseAgyUsage(stdout: string, now: Date): PlanLimit[] {
  let doc: { status?: string; command?: { data?: { groups?: { name?: string; buckets?: { window?: string; remaining_fraction?: number; reset_time?: string }[] }[] } } };
  try {
    doc = JSON.parse(stdout) as typeof doc;
  } catch {
    return [];
  }
  if (doc.status !== "SUCCESS") return [];
  const groups = doc.command?.data?.groups;
  if (!Array.isArray(groups)) return [];
  const readAt = now.toISOString();
  const out: PlanLimit[] = [];
  for (const g of groups) {
    if (!g.name || !Array.isArray(g.buckets)) continue;
    const windows: PlanLimitWindow[] = [];
    for (const b of g.buckets) {
      if (typeof b.remaining_fraction !== "number") continue;
      const win: PlanLimitWindow["window"] = b.window === "5h" ? "5h" : b.window === "weekly" ? "weekly" : "30d";
      windows.push({
        window: win,
        used: clamp01(1 - b.remaining_fraction),
        resets_at: b.reset_time ?? readAt,
      });
    }
    if (windows.length > 0) {
      out.push({ provider: "antigravity", group: g.name, windows, read_at: readAt });
    }
  }
  return out;
}

export function agyUsageReader(run: Runner, now: () => Date): { provider: "antigravity"; read(): Promise<PlanLimit[]> } {
  return {
    provider: "antigravity",
    async read() {
      const r = await run.run("agy", ["-p", "/usage", "--output-format", "json"], { cwd: tmpdir(), timeoutMs: 40_000 });
      if (r.code !== 0) return [];
      return parseAgyUsage(r.stdout, now());
    },
  };
}

interface CodexRateSlot {
  used_percent?: number;
  window_minutes?: number;
  resets_at?: number;
}

/** Parses the latest `token_count` `rate_limits` record from a Codex session JSONL string.
 * `read_at` is that record's own `timestamp` when the line has a valid one, else `now`, so old data shows as old. */
export function parseCodexUsage(jsonl: string, now: Date): PlanLimit | undefined {
  let latest: { primary?: CodexRateSlot | null; secondary?: CodexRateSlot | null; plan_type?: string | null } | undefined;
  let stamp: string | undefined;
  for (const line of jsonl.split("\n")) {
    if (!line.includes("rate_limits")) continue;
    try {
      const ev = JSON.parse(line) as { type?: string; timestamp?: string; payload?: { type?: string; rate_limits?: typeof latest } };
      if (ev.type === "event_msg" && ev.payload?.type === "token_count" && ev.payload.rate_limits) {
        latest = ev.payload.rate_limits;
        stamp = typeof ev.timestamp === "string" && !Number.isNaN(Date.parse(ev.timestamp)) ? new Date(ev.timestamp).toISOString() : undefined;
      }
    } catch {
      /* ignore partial line */
    }
  }
  if (!latest) return undefined;
  const readAt = stamp ?? now.toISOString();
  const toWindow = (slot: CodexRateSlot | null | undefined, fallback: PlanLimitWindow["window"]): PlanLimitWindow | null => {
    if (!slot || typeof slot.used_percent !== "number") return null;
    const mins = slot.window_minutes;
    const window: PlanLimitWindow["window"] = mins === undefined ? fallback : mins <= 360 ? "5h" : mins <= 10_080 ? "weekly" : "30d";
    const resets = typeof slot.resets_at === "number" ? new Date(slot.resets_at * 1000).toISOString() : readAt;
    return { window, used: clamp01(slot.used_percent / 100), resets_at: resets };
  };
  const windows = [toWindow(latest.primary, "5h"), toWindow(latest.secondary, "weekly")].filter((w): w is PlanLimitWindow => w !== null);
  if (windows.length === 0) return undefined;
  const plan = latest.plan_type ? latest.plan_type.charAt(0).toUpperCase() + latest.plan_type.slice(1) : undefined;
  return { provider: "codex", ...(plan ? { plan } : {}), windows, read_at: readAt };
}

function newestSessionFiles(dir: string, limit = 8): string[] {
  const files: { path: string; mtime: number }[] = [];
  const walk = (d: string) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".jsonl")) {
        try { files.push({ path: p, mtime: statSync(p).mtimeMs }); } catch { /* skip */ }
      }
    }
  };
  walk(dir);
  files.sort((a, b) => b.mtime - a.mtime);
  return files.slice(0, limit).map((f) => f.path);
}

/** Reads the most recent Codex CLI session telemetry under `~/.codex/sessions`. */
export function codexUsageReader(now: () => Date, home: () => string | undefined = () => join(homedir(), ".codex")): { provider: "codex"; read(): Promise<PlanLimit[]> } {
  return {
    provider: "codex",
    async read() {
      const root = home();
      if (!root) return [];
      for (const file of newestSessionFiles(join(root, "sessions"))) {
        try {
          const parsed = parseCodexUsage(readFileSync(file, "utf8"), now());
          if (parsed) return [parsed];
        } catch {
          /* skip unreadable file */
        }
      }
      return [];
    },
  };
}
