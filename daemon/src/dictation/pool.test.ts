import { describe, expect, it, vi } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { GroqError, KeyPool, retryAfterSeconds, type GroqKey } from "./pool.ts";

const keys: GroqKey[] = [
  { id: "a", key: "gsk_a" },
  { id: "b", key: "gsk_b" },
  { id: "c", key: "gsk_c" },
];

function ok(): Response {
  return new Response(JSON.stringify({ text: "ok" }), { status: 200 });
}

function status(code: number, headers: Record<string, string> = {}): Response {
  return new Response(`error ${code}`, { status: code, headers });
}

/** Attempt that answers each key from a script; keys absent from the script succeed. */
function scripted(script: Record<string, () => Response>) {
  const used: string[] = [];
  const attempt = vi.fn(async (key: GroqKey) => {
    used.push(key.id);
    return script[key.id]?.() ?? ok();
  });
  return { attempt, used };
}

describe("retryAfterSeconds", () => {
  it("reads retry-after first", () => {
    expect(retryAfterSeconds(new Headers({ "retry-after": "12" }))).toBe(12);
  });

  it("parses Groq reset durations and takes the longest", () => {
    expect(
      retryAfterSeconds(
        new Headers({
          "x-ratelimit-reset-requests": "2m30s",
          "x-ratelimit-reset-tokens": "45.2s",
        }),
      ),
    ).toBe(150);
    expect(retryAfterSeconds(new Headers({ "x-ratelimit-reset-audio-seconds": "1h" }))).toBe(3600);
    expect(retryAfterSeconds(new Headers({ "x-ratelimit-reset-requests": "500ms" }))).toBe(0.5);
  });

  it("returns undefined when the response names no reset", () => {
    expect(retryAfterSeconds(new Headers())).toBeUndefined();
  });
});

describe("KeyPool", () => {
  it("rotates round-robin across keys", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock(), keys });
    const { attempt, used } = scripted({});
    for (let i = 0; i < 4; i += 1) await pool.run(attempt);
    expect(used).toEqual(["a", "b", "c", "a"]);
  });

  it("cools a 429 key for retry-after seconds, then reuses it", async () => {
    const clock = fixedClock();
    const pool = new KeyPool({ cooldownMinutes: 5, clock, keys: keys.slice(0, 2) });
    const script: Record<string, () => Response> = { a: () => status(429, { "retry-after": "30" }) };
    const { attempt, used } = scripted(script);

    await pool.run(attempt);
    expect(used).toEqual(["a", "b"]);

    used.length = 0;
    await pool.run(attempt);
    expect(used).toEqual(["b"]);

    clock.advance(30_000);
    delete script.a;
    used.length = 0;
    await pool.run(attempt);
    expect(used).toEqual(["a"]);
  });

  it("uses the pool cool-down when a 429 names no reset", async () => {
    const clock = fixedClock();
    const pool = new KeyPool({ cooldownMinutes: 2, clock, keys: keys.slice(0, 2) });
    const script: Record<string, () => Response> = { a: () => status(429) };
    const { attempt, used } = scripted(script);
    await pool.run(attempt);

    clock.advance(119_000);
    used.length = 0;
    await pool.run(attempt);
    expect(used).toEqual(["b"]);

    clock.advance(1_000);
    delete script.a;
    used.length = 0;
    await pool.run(attempt);
    expect(used).toEqual(["a"]);
  });

  it("moves past a 5xx without cooling the key", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock(), keys: keys.slice(0, 2) });
    const { attempt, used } = scripted({ a: () => status(503) });
    await pool.run(attempt);
    expect(used).toEqual(["a", "b"]);
    used.length = 0;
    await pool.run(attempt);
    expect(used).toEqual(["a", "b"]);
  });

  it("stops at once on a 400 without trying other keys", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock(), keys });
    const { attempt, used } = scripted({ a: () => status(400) });
    const error = await pool.run(attempt).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GroqError);
    expect((error as GroqError).code).toBe("GROQ_REQUEST");
    expect(used).toEqual(["a"]);
  });

  it("marks a 401 key invalid and reports GROQ_KEYS_INVALID when none remain", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock(), keys: keys.slice(0, 1) });
    const { attempt } = scripted({ a: () => status(401) });
    await expect(pool.run(attempt)).rejects.toMatchObject({ code: "GROQ_KEYS_INVALID" });
    await expect(pool.run(attempt)).rejects.toMatchObject({ code: "GROQ_KEYS_INVALID" });
  });

  it("reports GROQ_KEYS_LIMITED when every key is cooling", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock(), keys: keys.slice(0, 1) });
    const { attempt } = scripted({ a: () => status(429, { "retry-after": "60" }) });
    await expect(pool.run(attempt)).rejects.toMatchObject({ code: "GROQ_KEYS_LIMITED" });
  });

  it("reports GROQ_NO_KEYS with an empty pool", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock() });
    await expect(pool.run(async () => ok())).rejects.toMatchObject({ code: "GROQ_NO_KEYS" });
  });

  it("maxKeys limits how many keys one call tries", async () => {
    const pool = new KeyPool({ cooldownMinutes: 1, clock: fixedClock(), keys });
    const { attempt, used } = scripted({ a: () => status(429, { "retry-after": "9" }) });
    await expect(pool.run(attempt, { maxKeys: 1 })).rejects.toMatchObject({ code: "GROQ_FAILED" });
    expect(used).toEqual(["a"]);
  });
});
