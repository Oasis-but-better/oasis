// Recorder: writes real lead sessions to daemon/src/testing/fixtures/recorded/ for later UI review
// (daemon/build-plan.md, "Expect to rework the chat and transcript").
// Two files per recording: `<session>-<start>.jsonl` (the session log lines, as the app would receive them) and
// `<session>-<start>.responses.json` (the model's raw responses, loadable by testing/fakeProvider.ts).

import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { LogEvent } from "../contract/index.ts";
import { redactDeep } from "../store/redact.ts";
import type { RecordedResponse } from "../testing/fakeProvider.ts";

export const RECORDED_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../testing/fixtures/recorded");

export class Recorder {
  private readonly responses = new Map<string, RecordedResponse[]>();
  private readonly stems = new Map<string, string>();

  /**
   * `dir` defaults to RECORDED_DIR. `stamp` names the files (pass the clock's time for stable names).
   * `secrets` are the known secret values: responses go through the store's redaction before they reach disk.
   */
  constructor(
    private readonly dir: string = RECORDED_DIR,
    private readonly stamp: () => string = () => new Date().toISOString(),
    private readonly secrets: () => readonly string[] = () => [],
  ) {
    mkdirSync(this.dir, { recursive: true });
  }

  private stem(session: string): string {
    let s = this.stems.get(session);
    if (!s) {
      s = join(this.dir, `${session.replace(/[^a-zA-Z0-9_-]/g, "-")}-${this.stamp().replace(/[^0-9TZ]/g, "")}`);
      this.stems.set(session, s);
    }
    return s;
  }

  /** Call with each line the store returns (already redacted). */
  event(e: LogEvent): void {
    appendFileSync(`${this.stem(e.session)}.jsonl`, `${JSON.stringify(redactDeep(e, this.secrets()))}\n`);
  }

  /** Call with each finished provider response, in order. */
  response(session: string, m: AssistantMessage): void {
    const list = this.responses.get(session) ?? [];
    list.push(redactDeep({
      content: m.content.map((c) =>
        c.type === "text"
          ? { type: "text", text: c.text }
          : c.type === "thinking"
            ? { type: "thinking", text: c.thinking }
            : { type: "toolCall", id: c.id, name: c.name, arguments: c.arguments as Record<string, unknown> },
      ),
      stopReason: m.stopReason,
      ...(m.errorMessage ? { errorMessage: m.errorMessage } : {}),
    } as RecordedResponse, this.secrets()));
    this.responses.set(session, list);
    writeFileSync(`${this.stem(session)}.responses.json`, JSON.stringify(list, null, 2));
  }
}
