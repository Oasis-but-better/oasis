// Golden files: each recorded vendor stream (daemon/src/testing/fixtures/recorded/) through its mapper.
// A CLI format change shows up here. To accept a new format: re-record, then `vitest -u`.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { WorkerEvent } from "../contract/index.ts";
import { AcpMapper } from "./antigravity.ts";
import { ClaudeMapper } from "./claude.ts";
import { CodexMapper } from "./codex.ts";
import { AppServerMapper } from "./codexAppServer.ts";
import type { LineMapper } from "./types.ts";

const rec = (name: string) => fileURLToPath(new URL(`../testing/fixtures/recorded/${name}`, import.meta.url));
const lines = (name: string) => readFileSync(rec(name), "utf8").split("\n").filter(Boolean);
const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";

function run(mapper: LineMapper, name: string): WorkerEvent[] {
  const out: WorkerEvent[] = [];
  for (const l of lines(name)) out.push(...mapper.map(l));
  out.push(...mapper.end());
  return out;
}

describe("recorded streams", () => {
  it("claude-code: hello.txt", async () => {
    const m = new ClaudeMapper({ now: () => new Date("2026-11-21T18:00:00Z") });
    const events = run(m, "claude-hello.ndjson");
    await expect(json(events)).toMatchFileSnapshot(rec("claude-hello.events.json"));
    expect(m.sessionId()).toBe("00000000-0000-0000-0000-000000000001");
    expect(m.outcome()).toMatchObject({ finished: true, failed: false, blocked: [] });
    expect(m.limits()[0]?.windows.map((w) => w.window)).toEqual(["5h", "weekly"]);
  });

  it("codex: hello.txt", async () => {
    const m = new CodexMapper();
    const events = run(m, "codex-hello.ndjson");
    await expect(json(events)).toMatchFileSnapshot(rec("codex-hello.events.json"));
    expect(m.sessionId()).toBe("00000000-0000-0000-0000-000000000001");
    expect(m.outcome()).toMatchObject({ finished: true, failed: false });
  });

  it("antigravity ACP: hello.txt", async () => {
    const m = new AcpMapper();
    const events: WorkerEvent[] = [];
    for (const l of lines("agy-acp-hello.ndjson")) {
      const rec = JSON.parse(l) as { dir: string; msg: { method?: string; params?: { update?: Record<string, unknown> }; result?: Record<string, unknown> } };
      if (rec.dir !== "in") continue;
      if (rec.msg.method === "session/update") events.push(...m.update(rec.msg.params?.update ?? {}));
      else if (rec.msg.result && "stopReason" in rec.msg.result) events.push(...m.finish(rec.msg.result));
    }
    events.push(...m.end());
    await expect(json(events)).toMatchFileSnapshot(rec("agy-acp-hello.events.json"));
    expect(m.outcome()).toMatchObject({ finished: true, failed: false, blocked: [] });
  });

  it("codex app-server: hello.txt with a command approval (CLI 0.147.0, Free plan)", async () => {
    const m = new AppServerMapper();
    const events: WorkerEvent[] = [];
    for (const l of lines("codex-appserver-approval.ndjson")) {
      const r = JSON.parse(l) as { dir: string; msg: { method?: string; id?: number; params?: Record<string, unknown> } };
      if (r.dir !== "in" || !r.msg.method || r.msg.id !== undefined) continue;
      if (r.msg.method === "turn/completed") events.push(...m.complete((r.msg.params?.turn ?? {}) as Record<string, unknown>));
      else events.push(...m.notify(r.msg.method, r.msg.params ?? {}));
    }
    events.push(...m.end());
    await expect(json(events)).toMatchFileSnapshot(rec("codex-appserver-approval.events.json"));
    expect(m.outcome()).toMatchObject({ finished: true, failed: false, blocked: [], summary: "done" });
  });
});
