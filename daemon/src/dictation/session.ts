// One dictation recording. Collects 16 kHz mono PCM, emits a `draft` about every 1.5 s, and a `final` on stop.
// Frames follow docs/protocol.md: {type: "dictation", id, draft | final}, plus {type: "dictation", id, error}
// when a transcription fails. Drafts transcribe the latest 10 s; stop transcribes the whole recording.
// A recording stops itself at 2:00.

import { systemClock } from "../core/clock.ts";
import type { Clock } from "../core/interfaces.ts";
import { type GroqKey, GroqError, KeyPool } from "./pool.ts";
import { SAMPLE_RATE, encodeWav } from "./wav.ts";

export const GROQ_TRANSCRIBE_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
export const DEFAULT_DICTATION_MODEL = "whisper-large-v3-turbo";
export const DRAFT_INTERVAL_MS = 1500;

const BYTES_PER_SECOND = SAMPLE_RATE * 2;
/** Drafts transcribe only this much of the newest audio. */
export const DRAFT_WINDOW_BYTES = 10 * BYTES_PER_SECOND;
/** A recording stops itself at 2:00. */
export const MAX_RECORDING_BYTES = 120 * BYTES_PER_SECOND;

/** Whisper's prompt is short; the vocabulary hint is cut to fit. */
const MAX_PROMPT_CHARS = 800;

/** Code used when a failure carries no GroqError code, such as a network error. */
const FALLBACK_ERROR_CODE = "GROQ_FAILED";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Every frame a session emits: `draft`, `final`, or `error` in place of either. */
export type DictationOutput =
  | { type: "dictation"; id: string; draft: string }
  | { type: "dictation"; id: string; final: string }
  | { type: "dictation"; id: string; error: string };

export interface DictationOptions {
  id: string;
  pool: KeyPool;
  /** Receives each draft, the final frame, or an error frame, in order. */
  sink: (frame: DictationOutput) => void;
  /** Workspace names, repo names, branch and file names, task titles. Passed to Whisper as the prompt. */
  vocabulary?: readonly string[];
  model?: string;
  fetch?: FetchLike;
  clock?: Clock;
  draftIntervalMs?: number;
}

export class DictationSession {
  private readonly id: string;
  private readonly pool: KeyPool;
  private readonly sink: (frame: DictationOutput) => void;
  private readonly prompt: string | undefined;
  private readonly model: string;
  private readonly fetchImpl: FetchLike;
  private readonly clock: Clock;
  private readonly draftIntervalMs: number;

  private readonly chunks: Uint8Array[] = [];
  private bytes = 0;
  private draftedBytes = 0;
  private lastDraftAt: number;
  private draftInFlight = false;
  private draftAbort: AbortController | undefined;
  private stopped = false;
  private finishing: Promise<string | undefined> | undefined;

  constructor(options: DictationOptions) {
    this.id = options.id;
    this.pool = options.pool;
    this.sink = options.sink;
    this.prompt = promptFrom(options.vocabulary ?? []);
    this.model = options.model ?? DEFAULT_DICTATION_MODEL;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.clock = options.clock ?? systemClock;
    this.draftIntervalMs = options.draftIntervalMs ?? DRAFT_INTERVAL_MS;
    this.lastDraftAt = this.clock.now().getTime();
  }

  /**
   * Append one binary frame of 16-bit little-endian mono PCM at 16 kHz.
   * Audio past 2:00 is dropped and the recording stops itself. Frames after stop are ignored.
   */
  push(chunk: Uint8Array): void {
    if (this.stopped) return;
    if (chunk.byteLength % 2 !== 0) throw new RangeError("dictation frames are whole 16-bit samples");
    if (chunk.byteLength === 0) return;
    const room = MAX_RECORDING_BYTES - this.bytes;
    const kept = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(kept);
    this.bytes += kept.byteLength;
    if (this.bytes >= MAX_RECORDING_BYTES) {
      void this.stop();
      return;
    }
    const due = this.clock.now().getTime() - this.lastDraftAt >= this.draftIntervalMs;
    if (due && !this.draftInFlight && this.bytes > this.draftedBytes) this.startDraft();
  }

  /**
   * Stop recording, send the whole recording once, and emit the `final` frame.
   * A failed transcription emits an `error` frame instead and resolves undefined. Repeat calls return the same result.
   */
  stop(): Promise<string | undefined> {
    this.finishing ??= this.finish();
    return this.finishing;
  }

  private async finish(): Promise<string | undefined> {
    this.stopped = true;
    this.draftAbort?.abort();
    try {
      const text = this.bytes === 0 ? "" : await this.transcribe(this.audio(), { maxKeys: Infinity });
      this.sink({ type: "dictation", id: this.id, final: text });
      return text;
    } catch (error) {
      this.sink({ type: "dictation", id: this.id, error: errorCode(error) });
      return undefined;
    }
  }

  private startDraft(): void {
    this.draftInFlight = true;
    this.lastDraftAt = this.clock.now().getTime();
    this.draftedBytes = this.bytes;
    const abort = new AbortController();
    this.draftAbort = abort;
    this.transcribe(this.recentAudio(), { signal: abort.signal, maxKeys: 1 })
      .then((text) => {
        if (!this.stopped) this.sink({ type: "dictation", id: this.id, draft: text });
      })
      .catch((error: unknown) => {
        if (!this.stopped) this.sink({ type: "dictation", id: this.id, error: errorCode(error) });
      })
      .finally(() => {
        this.draftInFlight = false;
      });
  }

  private async transcribe(pcm: Uint8Array, options: { signal?: AbortSignal; maxKeys: number }): Promise<string> {
    const wav = encodeWav(pcm);
    const response = await this.pool.run(
      (key: GroqKey) => {
        const form = new FormData();
        form.append("file", new Blob([wav], { type: "audio/wav" }), "audio.wav");
        form.append("model", this.model);
        form.append("response_format", "json");
        if (this.prompt !== undefined) form.append("prompt", this.prompt);
        return this.fetchImpl(GROQ_TRANSCRIBE_URL, {
          method: "POST",
          headers: { Authorization: `Bearer ${key.key}` },
          body: form,
          signal: options.signal,
        });
      },
      { signal: options.signal, maxKeys: options.maxKeys },
    );
    const body = (await response.json()) as { text?: unknown };
    if (typeof body.text !== "string") throw new GroqError("Groq returned no transcript text", "GROQ_REQUEST");
    return body.text.trim();
  }

  /** All audio so far, as one buffer. */
  private audio(): Uint8Array {
    const out = new Uint8Array(this.bytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  /** The latest 10 s of audio, for a draft. */
  private recentAudio(): Uint8Array {
    const all = this.audio();
    return all.byteLength <= DRAFT_WINDOW_BYTES ? all : all.subarray(all.byteLength - DRAFT_WINDOW_BYTES);
  }
}

function errorCode(error: unknown): string {
  return error instanceof GroqError ? error.code : FALLBACK_ERROR_CODE;
}

function promptFrom(vocabulary: readonly string[]): string | undefined {
  const text = vocabulary
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
    .join(", ")
    .slice(0, MAX_PROMPT_CHARS)
    .trim();
  return text.length > 0 ? text : undefined;
}
