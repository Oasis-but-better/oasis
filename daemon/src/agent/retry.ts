// Provider retries (daemon/agent-loop.md, "Failures"): up to 3 tries with backoff at the step boundary, never
// mid-tool. A response that fails before it produced any content is retried; one that failed after content
// streamed is not (the loop already showed it). After the last try the error reaches the loop, which stops.

import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream, isRetryableAssistantError,
  type AssistantMessage, type AssistantMessageEvent,
} from "@earendil-works/pi-ai";

export interface RetryOptions {
  /** Total tries, first one included. Default 3. */
  maxTries?: number;
  /** Delay before try n+1 is baseDelayMs * 2^(n-1). Default 1000. */
  baseDelayMs?: number;
  /** Injected so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; error: string }) => void;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const COMMIT_EVENTS = new Set<AssistantMessageEvent["type"]>(["text_start", "thinking_start", "toolcall_start", "done"]);

export function withRetry(inner: StreamFn, o: RetryOptions = {}): StreamFn {
  const maxTries = o.maxTries ?? 3;
  const base = o.baseDelayMs ?? 1000;
  const sleep = o.sleep ?? realSleep;
  return (model, context, options) => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      for (let attempt = 1; attempt <= maxTries; attempt++) {
        const stream = await inner(model, context, options);
        const buffered: AssistantMessageEvent[] = [];
        let committed = false;
        let failed: AssistantMessage | undefined;
        for await (const ev of stream) {
          if (committed) {
            out.push(ev);
            continue;
          }
          if (ev.type === "error") {
            failed = ev.error;
            buffered.push(ev);
            break;
          }
          buffered.push(ev);
          if (COMMIT_EVENTS.has(ev.type)) {
            committed = true;
            for (const b of buffered) out.push(b);
            buffered.length = 0;
          }
        }
        if (committed) return;
        const err = failed ?? (await stream.result());
        const retry = attempt < maxTries && !options?.signal?.aborted && isRetryableAssistantError(err);
        if (!retry) {
          for (const b of buffered) out.push(b);
          if (!buffered.length) out.push({ type: "error", reason: err.stopReason === "aborted" ? "aborted" : "error", error: err });
          return;
        }
        const delayMs = base * 2 ** (attempt - 1);
        o.onRetry?.({ attempt, delayMs, error: err.errorMessage ?? "unknown error" });
        await sleep(delayMs);
      }
    })().catch((e: unknown) => {
      const message = e instanceof Error ? e.message : String(e);
      const err = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: emptyUsage(), stopReason: "error", errorMessage: message, timestamp: Date.now() } as AssistantMessage;
      out.push({ type: "error", reason: "error", error: err });
    });
    return out;
  };
}

function emptyUsage(): AssistantMessage["usage"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}
