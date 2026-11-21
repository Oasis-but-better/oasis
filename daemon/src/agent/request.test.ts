import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText, fauxToolCall, toToolDeclaration, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentLogEvent } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import type { LeadTool } from "../core/index.ts";
import { Store } from "../store/index.ts";
import { createFakeProvider } from "../testing/index.ts";
import { LeadAgent } from "./lead.ts";
import { Recorder } from "./recorder.ts";
import { buildRequest } from "./request.ts";
import { withRetry } from "./retry.ts";
import { promptSnapshot, systemPrompt } from "./prompt.ts";

const WS = "w1";
const S = `agent:${WS}`;
let dir: string;
let store: Store;
let fake: FauxProviderHandle;

const echo: LeadTool = {
  name: "oasis.echo", description: "echo", schema: { type: "object", properties: {} }, effect: "readOnly",
  run: async () => ({ ok: true, preview: "e", output: "e".repeat(1000) }),
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-req-"));
  store = new Store({ dataDir: dir, clock: fixedClock() });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("golden rebuild", () => {
  it("a logged turn rebuilds the exact request it was sent", async () => {
    fake = createFakeProvider([]);
    const clock = fixedClock();
    const sent: { messages: unknown[] }[] = [];
    const agent = new LeadAgent({
      store, clock, model: fake.getModel(), tools: [echo],
      streamFn: (m, c, o) => {
        sent.push(JSON.parse(JSON.stringify(c)));
        return fake.provider.streamSimple(m, c, o);
      },
    });
    fake.setResponses([
      fauxAssistantMessage([fauxText("looking"), fauxToolCall("oasis_echo", {}, { id: "c1" })]),
      fauxAssistantMessage([fauxText("done")]),
    ]);
    store.appendEvent(S, { type: "user_message", source: "ios", text: "hello" });
    await agent.notify(WS);
    const events = store.readEvents(S) as AgentLogEvent[];
    const contexts = events.filter((e) => e.type === "context");
    expect(contexts).toHaveLength(2);
    const snap = promptSnapshot(store, clock, WS);
    for (const [i, c] of contexts.entries()) {
      const built = buildRequest(events, {
        system: systemPrompt("balanced", snap.layer),
        tools: [toToolDeclaration({ name: "oasis_echo", description: echo.description, parameters: echo.schema })],
        model: { api: fake.getModel().api, provider: fake.getModel().provider, id: fake.getModel().id },
        wire: (n) => n.replace(/\./g, "_"),
        getBlob: (id) => store.getBlob(id),
        limits: agent.limits,
        upto: c.seq,
      });
      // Compare everything after the system message: roles, text and tool calls.
      const strip = (ms: unknown[]) =>
        ms.slice(1).map((m) => {
          const x = m as { role: string; content: unknown; toolCallId?: string; isError?: boolean };
          return { role: x.role, content: x.content, toolCallId: x.toolCallId, isError: x.isError };
        });
      expect(strip(built.messages)).toEqual(strip(sent[i]!.messages));
    }
  });
});

describe("retry wrapper", () => {
  it("passes a good response through untouched", async () => {
    fake = createFakeProvider([]);
    fake.setResponses([fauxAssistantMessage([fauxText("ok")])]);
    const fn = withRetry((m, c, o) => fake.provider.streamSimple(m, c, o), { sleep: async () => undefined });
    const msg = await (await fn(fake.getModel(), { messages: [{ role: "user", content: "x", timestamp: 0 }] } as never, {})).result();
    expect(msg.stopReason).toBe("stop");
  });
});

describe("recorder", () => {
  it("writes the log and the raw responses, loadable by the fake provider", async () => {
    const out = join(dir, "rec");
    const rec = new Recorder(out, () => "2026-11-21T08:32:04.000Z");
    fake = createFakeProvider([]);
    fake.setResponses([fauxAssistantMessage([fauxText("recorded")])]);
    const agent = new LeadAgent({
      store, clock: fixedClock(), model: fake.getModel(), tools: [], recorder: rec,
      streamFn: (m, c, o) => fake.provider.streamSimple(m, c, o),
    });
    store.appendEvent(S, { type: "user_message", source: "ios", text: "hi" });
    await agent.notify(WS);
    const files = readdirSync(out).sort();
    expect(files).toEqual(["agent-w1-20261121T083204000Z.jsonl", "agent-w1-20261121T083204000Z.responses.json"]);
    const lines = readFileSync(join(out, files[0]!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(["turn_started", "context", "assistant_text", "turn_ended"]);
    const responses = JSON.parse(readFileSync(join(out, files[1]!), "utf8"));
    expect(responses).toEqual([{ content: [{ type: "text", text: "recorded" }], stopReason: "stop" }]);
  });
});

describe("recorder redaction", () => {
  it("redacts model text and tool arguments before writing responses", () => {
    const out = join(dir, "rec2");
    const rec = new Recorder(out, () => "2026-11-21T08:32:04.000Z", () => ["hunter2-known-secret"]);
    rec.response(S, fauxAssistantMessage([
      fauxText("the key is hunter2-known-secret and sk-abcdef123456789012345"),
      fauxToolCall("oasis_echo", { token: "hunter2-known-secret", nested: { k: "sk-abcdef123456789012345" } }, { id: "c1" }),
    ]));
    const file = readdirSync(out).find((f) => f.endsWith(".responses.json"))!;
    const raw = readFileSync(join(out, file), "utf8");
    expect(raw).not.toContain("hunter2-known-secret");
    expect(raw).not.toContain("sk-abcdef123456789012345");
    expect(raw).toContain("[redacted]");
  });
});
