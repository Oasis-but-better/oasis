import { describe, expect, it, vi } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { DictationSession, GROQ_TRANSCRIBE_URL, MAX_RECORDING_BYTES, type DictationOutput } from "./session.ts";
type DictationFrame = DictationOutput;
import { KeyPool, type GroqKey } from "./pool.ts";

const oneKey: GroqKey[] = [{ id: "a", key: "gsk_a" }];

interface Call {
  url: string;
  authorization: string;
  form: FormData;
}

/** Fake fetch. Each call gets the response `respond(index)` returns; calls are recorded. */
function groq(respond: (index: number) => Response) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ url, authorization: headers.Authorization ?? "", form: init?.body as FormData });
    return respond(calls.length - 1);
  });
  return { fetch, calls };
}

function text(value: string): Response {
  return new Response(JSON.stringify({ text: value }), { status: 200 });
}

function texts(...values: string[]): (index: number) => Response {
  return (index) => text(values[index] ?? "");
}

function pcm(bytes: number): Uint8Array {
  return new Uint8Array(bytes).fill(7);
}

/** Size of the WAV file a request carried: PCM bytes plus the 44-byte header. */
function wavSize(call: Call | undefined): number {
  return (call?.form.get("file") as Blob).size;
}

describe("DictationSession", () => {
  it("emits a draft about every 1.5 s with all audio so far", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch, calls } = groq(texts("hel", "hello there"));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: (f) => frames.push(f), fetch, clock });

    session.push(pcm(1000));
    clock.advance(1499);
    session.push(pcm(1000));
    expect(calls).toHaveLength(0);

    clock.advance(1);
    session.push(pcm(1000));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toEqual({ type: "dictation", id: "d1", draft: "hel" });
    expect(wavSize(calls[0])).toBe(3000 + 44);

    clock.advance(1500);
    session.push(pcm(1000));
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[1]).toEqual({ type: "dictation", id: "d1", draft: "hello there" });
    expect(wavSize(calls[1])).toBe(4000 + 44);
  });

  it("does not draft again without new audio", async () => {
    const clock = fixedClock();
    const { fetch, calls } = groq(texts("hel"));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: () => {}, fetch, clock });
    session.push(pcm(1000));
    clock.advance(10_000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toHaveLength(0);
  });

  it("sends the whole recording once on stop and emits final last", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch, calls } = groq(texts("hel", "Hello there, Oasis."));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({
      id: "d1",
      pool,
      sink: (f) => frames.push(f),
      fetch,
      clock,
      vocabulary: ["oasis-daemon", " EventChips.swift ", ""],
    });

    session.push(pcm(1000));
    clock.advance(1500);
    session.push(pcm(1000));
    await vi.waitFor(() => expect(frames).toHaveLength(1));

    const finalText = await session.stop();
    expect(finalText).toBe("Hello there, Oasis.");
    expect(frames.at(-1)).toEqual({ type: "dictation", id: "d1", final: "Hello there, Oasis." });
    expect(calls).toHaveLength(2);
    expect(wavSize(calls[1])).toBe(2000 + 44);

    const [call] = calls.slice(-1);
    expect(call?.url).toBe(GROQ_TRANSCRIBE_URL);
    expect(call?.authorization).toBe("Bearer gsk_a");
    expect(call?.form.get("model")).toBe("whisper-large-v3-turbo");
    expect(call?.form.get("prompt")).toBe("oasis-daemon, EventChips.swift");
  });

  it("writes a RIFF WAV body in each request", async () => {
    const clock = fixedClock();
    const { fetch, calls } = groq(texts("x"));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: () => {}, fetch, clock });
    session.push(pcm(4));
    await session.stop();

    const file = new Uint8Array(await (calls[0]?.form.get("file") as Blob).arrayBuffer());
    expect(String.fromCharCode(...file.subarray(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...file.subarray(8, 12))).toBe("WAVE");
    expect(new DataView(file.buffer).getUint32(40, true)).toBe(4);
  });

  it("emits final without a request when nothing was recorded", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch, calls } = groq(texts());
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: (f) => frames.push(f), fetch, clock });
    expect(await session.stop()).toBe("");
    expect(calls).toHaveLength(0);
    expect(frames).toEqual([{ type: "dictation", id: "d1", final: "" }]);
  });

  it("emits an error frame for a failed draft and keeps the session going", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch, calls } = groq((index) =>
      index === 0 ? new Response("boom", { status: 500 }) : text(index === 1 ? "second" : "final"),
    );
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: (f) => frames.push(f), fetch, clock });

    session.push(pcm(1000));
    clock.advance(1500);
    session.push(pcm(1000));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toEqual({ type: "dictation", id: "d1", error: "GROQ_FAILED" });

    clock.advance(1500);
    session.push(pcm(1000));
    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames[1]).toEqual({ type: "dictation", id: "d1", draft: "second" });
    expect(await session.stop()).toBe("final");
    expect(calls).toHaveLength(3);
  });

  it("drafts only the latest 10 s, while stop sends the whole recording", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch, calls } = groq(texts("tail", "all"));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: (f) => frames.push(f), fetch, clock });

    session.push(pcm(400_000)); // 12.5 s
    clock.advance(1500);
    session.push(pcm(2));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(wavSize(calls[0])).toBe(320_000 + 44);

    expect(await session.stop()).toBe("all");
    expect(wavSize(calls[1])).toBe(400_002 + 44);
  });

  it("stops itself at 2:00 and emits final, dropping later audio", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch, calls } = groq(texts("two minutes"));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: (f) => frames.push(f), fetch, clock });

    session.push(pcm(MAX_RECORDING_BYTES + 1000));
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toEqual({ type: "dictation", id: "d1", final: "two minutes" });
    expect(wavSize(calls[0])).toBe(MAX_RECORDING_BYTES + 44);

    expect(() => session.push(pcm(2))).not.toThrow();
    expect(await session.stop()).toBe("two minutes");
    expect(calls).toHaveLength(1);
    expect(frames).toHaveLength(1);
  });

  it("emits an error frame, not a rejection, when the final fails", async () => {
    const clock = fixedClock();
    const frames: DictationFrame[] = [];
    const { fetch } = groq(() => new Response("bad", { status: 400 }));
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: (f) => frames.push(f), fetch, clock });

    session.push(pcm(1000));
    expect(await session.stop()).toBeUndefined();
    expect(frames).toEqual([{ type: "dictation", id: "d1", error: "GROQ_REQUEST" }]);
  });

  it("rejects a partial 16-bit sample", () => {
    const clock = fixedClock();
    const pool = new KeyPool({ cooldownMinutes: 1, clock, keys: oneKey });
    const session = new DictationSession({ id: "d1", pool, sink: () => {}, fetch: groq(texts()).fetch, clock });
    expect(() => session.push(pcm(3))).toThrow(RangeError);
  });
});
