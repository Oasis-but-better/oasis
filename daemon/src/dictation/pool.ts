// Round-robin pool of Groq API keys. Port of oasis-plugins/groq-voice/src/pool.js.
// Keys come from the caller (Keychain elsewhere); this module never reads env or shell profiles.

import { systemClock } from "../core/clock.ts";
import type { Clock } from "../core/interfaces.ts";

export interface GroqKey {
  id: string;
  key: string;
}

export type GroqErrorCode =
  | "GROQ_NO_KEYS"
  | "GROQ_REQUEST"
  | "GROQ_FAILED"
  | "GROQ_KEYS_INVALID"
  | "GROQ_KEYS_LIMITED";

/** Failure with a machine-readable code. */
export class GroqError extends Error {
  constructor(
    message: string,
    readonly code: GroqErrorCode,
  ) {
    super(message);
    this.name = "GroqError";
  }
}

const UNIT_SECONDS: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 };

/**
 * Seconds to wait from a 429 response: `retry-after`, else Groq's reset headers (`2m30s`, `45.2s`, `1h`).
 * Returns the longest reset when several are present, or undefined when the response names none.
 */
export function retryAfterSeconds(headers: Headers): number | undefined {
  const retry = Number(headers.get("retry-after"));
  if (Number.isFinite(retry) && retry > 0) return retry;
  let longest: number | undefined;
  for (const name of ["x-ratelimit-reset-requests", "x-ratelimit-reset-audio-seconds", "x-ratelimit-reset-tokens"]) {
    const value = headers.get(name);
    if (!value) continue;
    let seconds = 0;
    for (const [, amount, unit] of value.matchAll(/([\d.]+)(ms|h|m|s)/g)) {
      seconds += Number(amount) * (UNIT_SECONDS[unit ?? ""] ?? 0);
    }
    if (seconds > 0) longest = Math.max(longest ?? 0, seconds);
  }
  return longest;
}

interface KeyState {
  coolingUntil: number;
  invalid: boolean;
}

export interface KeyPoolOptions {
  /** Wait applied to a rate-limited key whose response names no reset time. */
  cooldownMinutes: number;
  clock?: Clock;
  keys?: readonly GroqKey[];
}

export class KeyPool {
  private readonly cooldownMs: number;
  private readonly clock: Clock;
  private keys: GroqKey[];
  private readonly state = new Map<string, KeyState>();
  private next = 0;

  constructor(options: KeyPoolOptions) {
    this.cooldownMs = options.cooldownMinutes * 60_000;
    this.clock = options.clock ?? systemClock;
    this.keys = [...(options.keys ?? [])];
  }

  /** Replace the key list, keeping state for keys that remain. */
  setKeys(keys: readonly GroqKey[]): void {
    this.keys = [...keys];
    for (const id of [...this.state.keys()]) {
      if (!keys.some((key) => key.id === id)) this.state.delete(id);
    }
    if (this.next >= keys.length) this.next = 0;
  }

  /**
   * Run `attempt(key)` on the next usable key, moving on when the key is rate limited, rejected,
   * or Groq fails with a server error.
   * @param attempt performs one request and returns its fetch Response.
   * @param options.maxKeys most keys to try; a draft tries one so it never spends every key's limit.
   * @returns the first successful response.
   */
  async run(
    attempt: (key: GroqKey) => Promise<Response>,
    options: { signal?: AbortSignal; maxKeys?: number } = {},
  ): Promise<Response> {
    if (this.keys.length === 0) {
      throw new GroqError("Add a Groq API key in Settings to use voice input.", "GROQ_NO_KEYS");
    }
    const candidates = this.order().slice(0, options.maxKeys ?? Infinity);
    if (candidates.length === 0) throw this.exhausted();
    let lastError = "";
    for (const key of candidates) {
      options.signal?.throwIfAborted();
      const state = this.stateOf(key.id);
      this.next = (this.keys.indexOf(key) + 1) % this.keys.length;
      const response = await attempt(key);
      if (response.ok) return response;
      const detail = await response.text().catch(() => "");
      const message = `HTTP ${response.status}${detail ? `: ${detail.slice(0, 300)}` : ""}`;
      if (response.status === 429) {
        const seconds = retryAfterSeconds(response.headers) ?? this.cooldownMs / 1000;
        state.coolingUntil = this.clock.now().getTime() + seconds * 1000;
      } else if (response.status === 401 || response.status === 403) {
        state.invalid = true;
      } else if (response.status < 500) {
        throw new GroqError(`Groq rejected the recording (${message})`, "GROQ_REQUEST");
      }
      lastError = message;
    }
    if (this.order().length === 0) throw this.exhausted();
    throw new GroqError(`Groq failed with every key (${lastError})`, "GROQ_FAILED");
  }

  /** Keys in round-robin order starting after the last one used, skipping unusable ones. */
  private order(): GroqKey[] {
    const now = this.clock.now().getTime();
    const ordered = [...this.keys.slice(this.next), ...this.keys.slice(0, this.next)];
    return ordered.filter((key) => {
      const state = this.stateOf(key.id);
      return !state.invalid && state.coolingUntil <= now;
    });
  }

  private stateOf(id: string): KeyState {
    let state = this.state.get(id);
    if (state === undefined) {
      state = { coolingUntil: 0, invalid: false };
      this.state.set(id, state);
    }
    return state;
  }

  private exhausted(): GroqError {
    const waits = this.keys
      .map((key) => this.stateOf(key.id))
      .filter((state) => !state.invalid)
      .map((state) => state.coolingUntil);
    if (waits.length === 0) {
      return new GroqError("Every Groq key was rejected as invalid; replace them in Settings.", "GROQ_KEYS_INVALID");
    }
    const until = new Date(Math.min(...waits)).toISOString();
    return new GroqError(`Every Groq key is at its limit until ${until}; add another key in Settings.`, "GROQ_KEYS_LIMITED");
  }
}
