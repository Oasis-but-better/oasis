// End to end over a real socket: pair, hello, workspace, chat with the fake provider, a plan, a worker (fake CLI).
// No network, no Keychain: keys come from an in-memory source and `gh` is never called for a folder source.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { commitFile, sh, tmp } from "../github/testkit.ts";
import { createPairCode } from "../server/index.ts";
import { createFakeProvider } from "../testing/index.ts";
import { ClaudeAdapter, spawnRunner } from "../workers/index.ts";
import { startDaemon, type Daemon } from "./daemon.ts";
import { memoryKeySource } from "./keys.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const fakeCli = join(here, "../testing/fakeWorkerCli.mjs");
const workerStream = join(here, "../testing/fixtures/worker-claude.ndjson");

type Frame = Record<string, unknown> & { type: string };

class Client {
  frames: Frame[] = [];
  ws: WebSocket;
  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on("message", (d, bin) => {
      if (!bin) this.frames.push(JSON.parse(d.toString()) as Frame);
    });
  }
  open() {
    return new Promise<this>((res, rej) => {
      this.ws.once("open", () => res(this));
      this.ws.once("error", rej);
    });
  }
  send(f: unknown) {
    this.ws.send(JSON.stringify(f));
  }
  async until(pred: () => boolean, what: string, ms = 10_000) {
    for (let waited = 0; !pred(); waited += 20) {
      if (waited > ms) throw new Error(`timeout waiting for ${what}; frames: ${JSON.stringify(this.frames.map((f) => f.type + (f.entity ? `:${String(f.entity)}` : ""))).slice(0, 600)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  of(type: string) {
    return this.frames.filter((f) => f.type === type);
  }
  events(type: string) {
    return this.of("event").map((f) => f.event as { type: string; text?: string }).filter((e) => e.type === type);
  }
  states(entity: string) {
    return this.of("state").filter((f) => f.entity === entity);
  }
  /** Send a command; resolves with its ack. */
  async cmd(cmd: string, args: unknown): Promise<Frame> {
    const id = `${cmd}-${Math.random().toString(36).slice(2)}`;
    this.send({ type: "command", id, cmd, args });
    await this.until(() => this.of("ack").some((a) => a.id === id), `ack of ${cmd}`);
    return this.of("ack").find((a) => a.id === id) as Frame;
  }
}

let base: string;
let repo: string;
let daemon: Daemon;
let fake: FauxProviderHandle;
let client: Client;

async function boot(): Promise<void> {
  fake = createFakeProvider([]);
  daemon = await startDaemon({
    dataDir: join(base, "data"),
    workspacesRoot: join(base, "Oasis"),
    machine: { id: "mac-test", name: "mac-test", model: "Mac", version: "0.0.0" },
    port: 0,
    keys: memoryKeySource({ deepseek: "sk-test-not-real" }),
    providers: () => ({ model: fake.getModel(), streamFn: (m, c, o) => fake.provider.streamSimple(m, c, o) }),
    adapters: {
      "claude-code": new ClaudeAdapter({ run: spawnRunner, rawDir: join(base, "raw"), bin: process.execPath, prefixArgs: [fakeCli, workerStream] }),
    },
    retry: { sleep: async () => undefined },
    idleTimer: false,
  });
  const { code } = createPairCode(daemon.store);
  const pairing = await new Client(daemon.port).open();
  pairing.send({ type: "pair", code, device: "test phone" });
  await pairing.until(() => pairing.of("paired").length > 0, "paired");
  const token = pairing.of("paired")[0]!.token as string;
  pairing.ws.close();
  client = await new Client(daemon.port).open();
  client.send({ type: "hello", token, app_version: "0.0.0", cursors: {} });
  await client.until(() => client.of("snapshot").length > 0, "snapshot");
}

async function createWorkspace(): Promise<string> {
  const ack = await client.cmd("workspace.create", {
    name: "Pebble", source: { kind: "folder", path: repo }, agent_provider: "deepseek", worker_provider: "claude-code",
  });
  expect(ack).toMatchObject({ ok: true, result: { workspace: "pebble" } });
  return "pebble";
}

beforeEach(async () => {
  base = tmp("oasis-daemon-");
  repo = join(base, "pebble-api");
  mkdirSync(repo);
  sh(repo, "init", "-b", "main");
  commitFile(repo, "README.md", "# pebble\n", "init");
  await boot();
});
afterEach(async () => {
  client.ws.terminate();
  await daemon.idle();
  await daemon.close();
  rmSync(base, { recursive: true, force: true });
});

describe("daemon end to end", () => {
  it("pair, hello, workspace.create, chat.send: delta frames, then assistant_text", async () => {
    const ws = await createWorkspace();
    expect(client.states("workspace")).toHaveLength(1);
    fake.setResponses([fauxAssistantMessage([fauxText("Hello from the lead agent, ready when you are.")])]);

    expect(await client.cmd("chat.send", { workspace: ws, text: "hi" })).toMatchObject({ ok: true });
    await client.until(() => client.events("assistant_text").length > 0, "assistant_text");

    expect(client.events("user_message")[0]).toMatchObject({ text: "hi" });
    expect(client.events("assistant_text")[0]!.text).toContain("Hello from the lead agent");
    const deltas = client.of("delta");
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.every((d) => d.session === "agent:pebble")).toBe(true);
    expect(deltas.map((d) => d.text).join("")).toContain("Hello from the lead agent");
  });

  it("a plan: propose, plan.start, the lead starts a worker, task states reach the app", async () => {
    const ws = await createWorkspace();
    const repoId = daemon.store.list<{ repos: { id: string }[] }>("workspaces")[0]!.repos[0]!.id;
    fake.setResponses([
      fauxAssistantMessage([
        fauxToolCall("oasis_propose_plan", {
          id: "p1", tasks: [{ title: "Add a file", repo: repoId, criteria: ["a.txt exists"] }],
        }, { id: "c1" }),
      ]),
      fauxAssistantMessage([
        fauxToolCall("oasis_start_worker", { task: 1, title: "Add a file", repo: repoId, branch: "task/1-add-a-file", provider: "claude-code" }, { id: "c2" }),
      ]),
      // Follow-up turns (after the tool result, after the worker's report).
      fauxAssistantMessage([fauxText("The worker is on it.")]),
      fauxAssistantMessage([fauxText("The worker finished.")]),
      fauxAssistantMessage([fauxText("Noted.")]),
    ]);

    await client.cmd("chat.send", { workspace: ws, text: "add a file" });
    await client.until(() => client.states("plan").length > 0, "plan state");
    expect(client.states("plan")[0]).toMatchObject({ id: "p1:1", value: { id: "p1", version: 1, started: false } });

    expect(await client.cmd("plan.start", { plan: "p1", version: 1 })).toMatchObject({ ok: true });
    expect(client.states("plan").at(-1)).toMatchObject({ value: { started: true } });

    await client.until(() => client.states("task").some((t) => ["prReady", "stuck", "stopped"].includes((t.value as { status: { kind: string } }).status.kind)), "worker end");
    const kinds = client.states("task").map((t) => (t.value as { status: { kind: string } }).status.kind);
    expect(kinds).toContain("queued");
    expect(kinds).toContain("running");
    expect(client.events("tool_call").some((e) => (e as { tool?: string }).tool === "oasis.start_worker")).toBe(true);
    expect(daemon.store.get("tasks", "1")).toBeTruthy();
  });
});
