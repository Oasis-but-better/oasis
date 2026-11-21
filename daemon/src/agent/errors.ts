// Classifies a failed model call for the `error` event: a code and, for a limit, when it resets.
// pi-ai keeps no response headers on the failed message, so the reset time is read from the error text
// (provider JSON bodies and wrapped messages carry `retry-after`, `resets_at` or "try again in ...").

const QUOTA = /insufficient_quota|quota|billing|usage.?limit|out of budget|available balance|insufficient balance/i;
const RATE = /rate.?limit|too many requests|(?<![a-z0-9])429(?![a-z0-9])/i;

export type FailureCode = "quota_exceeded" | "rate_limited" | "provider_error";

export function failureCode(message: string): FailureCode {
  if (QUOTA.test(message)) return "quota_exceeded";
  if (RATE.test(message)) return "rate_limited";
  return "provider_error";
}

const UNIT_MS: Record<string, number> = { ms: 1, millisecond: 1, s: 1000, sec: 1000, second: 1000, m: 60_000, min: 60_000, minute: 60_000, h: 3_600_000, hr: 3_600_000, hour: 3_600_000, d: 86_400_000, day: 86_400_000 };

/** ISO time the limit resets, or undefined when the text says nothing usable. */
export function parseResetsAt(message: string, now: Date): string | undefined {
  const abs = /resets?(?:[_ ]at)?["'\s:=]+(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i.exec(message);
  if (abs) {
    const t = Date.parse(abs[1]!.endsWith("Z") ? abs[1]! : `${abs[1]}Z`);
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  const rel = /(?:retry.?after(?:.?ms)?|try again in|resets? in|retry in)["'\s:=]+(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)?\b/i.exec(message);
  if (rel) {
    const raw = rel[0].toLowerCase();
    const u = rel[2]?.toLowerCase();
    const unit = u === undefined ? (raw.includes("ms") ? "ms" : "s") : u === "ms" || u === "s" ? u : u.replace(/s$/, "");
    const ms = Number(rel[1]) * (UNIT_MS[unit] ?? 1000);
    return new Date(now.getTime() + ms).toISOString();
  }
  return undefined;
}
