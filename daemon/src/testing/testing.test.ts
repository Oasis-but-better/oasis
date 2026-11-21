import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createModels } from "@earendil-works/pi-ai";
import { createFakeProvider, loadRecording } from "./fakeProvider.ts";

describe("fakeProvider", () => {
  it("replays the recorded responses in order", async () => {
    const fake = createFakeProvider(loadRecording("fixtures/lead-turn.json"));
    const models = createModels();
    models.setProvider(fake.provider);
    const ctx = { messages: [{ role: "user" as const, content: "go", timestamp: 0 }] };

    const first = await models.stream(fake.getModel(), ctx).result();
    expect(first.stopReason).toBe("toolUse");
    expect(first.content.map((c) => c.type)).toEqual(["thinking", "toolCall"]);

    const second = await models.stream(fake.getModel(), ctx).result();
    expect(second.stopReason).toBe("stop");
    expect(second.content[0]).toMatchObject({ type: "text" });
    expect(fake.getPendingResponseCount()).toBe(0);
  });
});

describe("fakeWorkerCli", () => {
  it("replays the recorded stream to stdout", () => {
    const cli = fileURLToPath(new URL("./fakeWorkerCli.mjs", import.meta.url));
    const fixture = fileURLToPath(new URL("./fixtures/worker-claude.ndjson", import.meta.url));
    const r = spawnSync("node", [cli, fixture, "--delay", "1"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const out = r.stdout.trim().split("\n").map((l) => JSON.parse(l) as { type: string });
    expect(out.map((o) => o.type)).toEqual(["system", "assistant", "assistant", "result"]);
  });
});
