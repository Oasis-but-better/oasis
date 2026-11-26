// End to end over a real socket: pair, hello, workspace, chat with the fake provider, a plan, a worker (fake CLI).
// No network, no Keychain: keys come from an in-memory source and `gh` is never called for a folder source.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxText, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { commitFile, sh, tmp } from "../github/testkit.ts";
import { createPairCode } from "../server/index.ts";
import { systemClock } from "../core/clock.ts";
import { Store } from "../store/index.ts";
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

async function boot(responses: Parameters<FauxProviderHandle["setResponses"]>[0] = [], extra: Partial<Parameters<typeof startDaemon>[0]> = {}): Promise<void> {
  fake = createFakeProvider([]);
  fake.setResponses(responses);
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
    ...extra,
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
  it("agents off: the snapshot says so, agent and worker commands are refused, workspaces still work", async () => {
    client.ws.terminate();
    await daemon.close();
    await boot([], { machine: { id: "mac-test", name: "mac-test", model: "Mac", version: "0.0.0", agents: false } });
    expect((client.of("snapshot")[0]!.machine as { agents?: boolean }).agents).toBe(false);
    const ws = await createWorkspace();
    expect(await client.cmd("chat.send", { workspace: ws, text: "hi" })).toMatchObject({ ok: false, error: "agents_off" });
    expect(await client.cmd("task.stop", { task: 1 })).toMatchObject({ ok: false, error: "agents_off" });
    expect(daemon.store.readEvents(`agent:${ws}`).some((e) => e.type === "user_message")).toBe(false);
  });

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

  it("chat.send with attachments: refuses unknown ids, logs the ids, saves the file next to the workspace", async () => {
    const ws = await createWorkspace();
    expect(await client.cmd("chat.send", { workspace: ws, text: "see", attachments: ["nope"] })).toMatchObject({ ok: false, error: "attachment not uploaded: nope" });
    const dir = join(daemon.store.dataDir, "attachments");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "f1"), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(dir, "f1.json"), JSON.stringify({ id: "f1", name: "dump.bin", type: "application/octet-stream", bytes: 4 }));
    fake.setResponses([fauxAssistantMessage([fauxText("Got the file, thanks for sending it over.")])]);
    expect(await client.cmd("chat.send", { workspace: ws, text: "", attachments: ["f1"] })).toMatchObject({ ok: true });
    await client.until(() => client.events("assistant_text").length > 0, "assistant_text");
    expect(client.events("user_message")[0]).toMatchObject({ attachments: ["f1"] });
    expect(existsSync(join(repo, ".oasis", "attachments", "f1-dump.bin"))).toBe(true);
    expect(sh(repo, "status", "--porcelain")).toBe("");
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

    expect(await client.cmd("plan.start", { plan: "p1", version: 1, model: "opus" })).toMatchObject({ ok: true });
    expect(client.states("plan").at(-1)).toMatchObject({ value: { started: true, worker_model: "opus" } });

    await client.until(() => client.states("task").some((t) => ["prReady", "stuck", "stopped"].includes((t.value as { status: { kind: string } }).status.kind)), "worker end");
    const kinds = client.states("task").map((t) => (t.value as { status: { kind: string } }).status.kind);
    expect(kinds).toContain("queued");
    expect(kinds).toContain("running");
    expect(client.events("tool_call").some((e) => (e as { tool?: string }).tool === "oasis.start_worker")).toBe(true);
    // The plan's model applies to a task on the workspace's default CLI.
    expect(daemon.store.get("tasks", "1")).toMatchObject({ provider: "claude-code", model: "opus" });
  });
});

describe("refresh", () => {
  it("acks ok with what ran, and skips a repeat inside the debounce", async () => {
    const first = await client.cmd("refresh", { what: ["limits"] });
    expect(first).toMatchObject({ ok: true, result: { refreshed: ["limits"], skipped: [] } });
    const again = await client.cmd("refresh", { what: ["limits"] });
    expect(again).toMatchObject({ ok: true, result: { refreshed: [], skipped: ["limits"] } });
    expect(await client.cmd("refresh", { what: ["nope"] })).toMatchObject({ ok: false });
  });
});

describe("contract gaps", () => {
  const memoryCall = (id = "m1") =>
    fauxAssistantMessage([fauxToolCall("oasis_propose_memory", { id, note: "use pnpm", reason: "you said so" }, { id: "c1" })]);

  it("ask.answer on a memory proposal saves the edited text and sends the workspace", async () => {
    const ws = await createWorkspace();
    fake.setResponses([memoryCall(), fauxAssistantMessage([fauxText("Noted.")])]);
    await client.cmd("chat.send", { workspace: ws, text: "remember pnpm" });
    await client.until(() => client.events("turn_paused").length > 0, "turn_paused");

    const ack = await client.cmd("ask.answer", { workspace: ws, call: "m1", answers: [{ text: "use pnpm, never npm" }] });
    expect(ack).toMatchObject({ ok: true });
    expect(daemon.store.get<{ memory: string[] }>("workspaces", ws)!.memory).toEqual(["use pnpm, never npm"]);
    expect(client.states("workspace").at(-1)).toMatchObject({ value: { memory: ["use pnpm, never npm"] } });
    expect(client.events("user_answer")).toHaveLength(1);
    await client.until(() => client.events("assistant_text").some((e) => e.text === "Noted."), "resumed turn");
    // A repeat of the same answer saves nothing twice.
    await client.cmd("ask.answer", { workspace: ws, call: "m1", answers: [{ text: "again" }] });
    expect(daemon.store.get<{ memory: string[] }>("workspaces", ws)!.memory).toEqual(["use pnpm, never npm"]);
  });

  it("ask.answer skipped discards a memory proposal", async () => {
    const ws = await createWorkspace();
    fake.setResponses([memoryCall(), fauxAssistantMessage([fauxText("Fine.")])]);
    await client.cmd("chat.send", { workspace: ws, text: "remember pnpm" });
    await client.until(() => client.events("turn_paused").length > 0, "turn_paused");
    expect(await client.cmd("ask.answer", { workspace: ws, call: "m1", skipped: true })).toMatchObject({ ok: true });
    expect(daemon.store.get<{ memory: string[] }>("workspaces", ws)!.memory).toEqual([]);
    await client.until(() => client.events("assistant_text").some((e) => e.text === "Fine."), "resumed turn");
  });

  it("apikey.set and apikey.remove update settings.api_keys, never the key", async () => {
    expect(await client.cmd("apikey.set", { provider: "deepseek", key: "sk-new-secret" })).toMatchObject({ ok: true, result: { set: true } });
    const last = () => client.states("setting").at(-1)!.value as { api_keys: Record<string, { set: boolean; updated_at?: string }> };
    expect(last().api_keys.deepseek).toMatchObject({ set: true });
    expect(last().api_keys.deepseek!.updated_at).toBeTruthy();
    expect(JSON.stringify(client.frames)).not.toContain("sk-new-secret");
    await client.cmd("apikey.remove", { provider: "deepseek" });
    expect(last().api_keys.deepseek).toMatchObject({ set: false });
  });

  it("decision.update: only the user retires or restores; the log keeps every line", async () => {
    const ws = await createWorkspace();
    daemon.store.appendEvent(`agent:${ws}`, { type: "decision", id: "d1", workspace: ws, title: "Use SQLite", decision: "SQLite", why: "simple" });
    expect(await client.cmd("decision.update", { workspace: ws, id: "d1", status: "retired", note: "moved to Postgres" })).toMatchObject({ ok: true });
    expect(await client.cmd("decision.update", { workspace: ws, id: "d1", status: "active" })).toMatchObject({ ok: true });
    const updates = daemon.store.readEvents(`agent:${ws}`).filter((e) => e.type === "decision_updated");
    expect(updates).toMatchObject([{ id: "d1", status: "retired", note: "moved to Postgres", source: "ios" }, { id: "d1", status: "active" }]);
    await client.until(() => client.of("event").filter((f) => (f.event as { type: string }).type === "decision_updated").length === 2, "decision_updated frames");
    expect(await client.cmd("decision.update", { workspace: ws, id: "d9", status: "retired" })).toMatchObject({ ok: false });
    expect(await client.cmd("decision.update", { workspace: ws, id: "d1", status: "gone" })).toMatchObject({ ok: false });
  });

  it("settings.update worker_homes: only for a CLI whose capability config_dir is true", async () => {
    expect(await client.cmd("settings.update", { worker_homes: { codex: "~/.codex-work" } })).toMatchObject({ ok: true });
    expect(await client.cmd("settings.update", { worker_homes: { antigravity: "~/.agy" } })).toMatchObject({ ok: false, error: expect.stringContaining("no config folder") });
  });

  it("settings.update compaction: ratios, keep turns, summary model, export", async () => {
    expect(await client.cmd("settings.update", { compact_prune_ratio: 0.4, compact_summary_ratio: 0.7, compact_keep_turns: 6, compact_keep_tokens: 20000, compact_model: "deepseek/deepseek-flash", decisions_export: true })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).toMatchObject({ compact_prune_ratio: 0.4, compact_summary_ratio: 0.7, compact_keep_turns: 6, compact_keep_tokens: 20000, compact_model: "deepseek/deepseek-flash", decisions_export: true });
    expect(await client.cmd("settings.update", { compact_prune_ratio: 0.8 })).toMatchObject({ ok: false }); // not below the summary point
    expect(await client.cmd("settings.update", { compact_summary_ratio: 1.5 })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { compact_keep_turns: 1 })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { compact_keep_tokens: 1000 })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { compact_model: "nonsense" })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { compact_model: null })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).not.toHaveProperty("compact_model");
  });

  it("settings.update user_name and merge_method", async () => {
    expect(await client.cmd("settings.update", { user_name: "  Ada   Lovelace ", merge_method: "rebase", worker_provider: "codex" })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).toMatchObject({ user_name: "Ada Lovelace", merge_method: "rebase", worker_provider: "codex" });
    expect(await client.cmd("settings.update", { merge_method: "fast-forward" })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { user_name: "" })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).not.toHaveProperty("user_name");
  });

  it("agent_model and context_limit: workspace.update and settings.update store them", async () => {
    const ws = await createWorkspace();
    expect(await client.cmd("workspace.update", { workspace: ws, agent_model: "deepseek-v4-pro", context_limit: 300_000 })).toMatchObject({ ok: true });
    expect(daemon.store.get("workspaces", ws)).toMatchObject({ agent_provider: "deepseek", agent_model: "deepseek-v4-pro", context_limit: 300_000 });
    expect(await client.cmd("workspace.update", { workspace: ws, context_limit: null })).toMatchObject({ ok: true });
    expect(daemon.store.get<{ context_limit?: number }>("workspaces", ws)!.context_limit).toBeUndefined();
    expect(await client.cmd("workspace.update", { workspace: ws, context_limit: 0 })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { agent_provider: "deepseek", agent_model: "deepseek-flash" })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).toMatchObject({ agent_provider: "deepseek", agent_model: "deepseek-flash" });
    expect(await client.cmd("settings.update", { context_limit: 800_000 })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).toMatchObject({ context_limit: 800_000 });
    expect(await client.cmd("settings.update", { context_limit: 0 })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { context_limit: null })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).not.toHaveProperty("context_limit");
  });

  it("settings.update worker_models: merges per CLI, null clears, bad id refused", async () => {
    expect(await client.cmd("settings.update", { worker_models: { codex: "gpt-5.6-terra", "claude-code": "opus" } })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).toMatchObject({ worker_models: { codex: "gpt-5.6-terra", "claude-code": "opus" } });
    expect(await client.cmd("settings.update", { worker_models: { codex: null } })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).toMatchObject({ worker_models: { "claude-code": "opus" } });
    expect(await client.cmd("settings.update", { worker_models: { "claude-code": "--help" } })).toMatchObject({ ok: false });
    expect(await client.cmd("settings.update", { worker_models: { "claude-code": null } })).toMatchObject({ ok: true });
    expect(client.states("setting").at(-1)!.value).not.toHaveProperty("worker_models");
  });

  it("startDaemon resumes an answered-but-not-resumed pause", async () => {
    const ws = await createWorkspace();
    fake.setResponses([memoryCall()]);
    await client.cmd("chat.send", { workspace: ws, text: "remember pnpm" });
    await client.until(() => client.events("turn_paused").length > 0, "turn_paused");
    client.ws.terminate();
    await daemon.idle();
    await daemon.close();
    // The daemon logged the answer's result, then crashed before the next turn started.
    const store = new Store({ dataDir: join(base, "data"), clock: systemClock });
    store.appendEvent("agent:pebble", { type: "user_answer", ask: "m1", source: "ios", answers: [{ text: "use pnpm" }] });
    store.appendEvent("agent:pebble", { type: "tool_result", call: "c1", ok: true, bytes: 4, preview: "ok" });
    store.close();

    await boot([fauxAssistantMessage([fauxText("Resumed after restart.")])]);
    await daemon.idle();
    const texts = daemon.store.readEvents("agent:pebble").filter((e) => e.type === "assistant_text").map((e) => (e as { text: string }).text);
    expect(texts).toContain("Resumed after restart.");
  });

  it("startDaemon closes a crash-cut turn and starts a new one", async () => {
    const ws = await createWorkspace();
    client.ws.terminate();
    await daemon.idle();
    await daemon.close();
    const store = new Store({ dataDir: join(base, "data"), clock: systemClock });
    store.appendEvent(`agent:${ws}`, { type: "user_message", source: "ios", text: "go" });
    store.appendEvent(`agent:${ws}`, { type: "turn_started", runtime: "oasis", model: "deepseek-flash", billing: "api", context_tokens: 10 });
    store.close();

    await boot([fauxAssistantMessage([fauxText("Picked up again.")])]);
    await daemon.idle();
    const evs = daemon.store.readEvents(`agent:${ws}`);
    expect(evs.some((e) => e.type === "turn_ended" && (e as { interrupted?: boolean }).interrupted)).toBe(true);
    expect(evs.some((e) => e.type === "assistant_text" && (e as { text: string }).text === "Picked up again.")).toBe(true);
  });

  it("keep awake: snapshot state, settings.update always holds caffeinate, off kills it, exit kills it", async () => {
    const spawned: { args: string[]; killed: boolean }[] = [];
    client.ws.terminate();
    await daemon.close();
    await boot([], { awakeSpawner: (args) => { const r = { args, killed: false }; spawned.push(r); return { kill: () => void (r.killed = true), onExit: () => undefined }; } });
    expect(client.of("snapshot")[0]!.keep_awake).toMatchObject({ held: false, reason: "Idle" });
    expect((client.of("snapshot")[0]!.settings as Record<string, unknown>).keep_awake).toBe("while_working");
    expect(await client.cmd("settings.update", { keep_awake: "always", keep_awake_on_battery: true })).toMatchObject({ ok: true });
    await client.until(() => client.states("keep_awake").some((f) => (f.value as { held: boolean }).held), "held");
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.args.slice(0, 2)).toEqual(["-i", "-w"]);
    expect(await client.cmd("settings.update", { keep_awake: "off" })).toMatchObject({ ok: true });
    await client.until(() => spawned[0]!.killed, "killed");
    expect(await client.cmd("settings.update", { keep_awake: "always" })).toMatchObject({ ok: true });
    await client.until(() => spawned.length === 2, "respawn");
    client.ws.terminate();
    await daemon.close();
    expect(spawned[1]!.killed).toBe(true);
    await boot(); // the shared afterEach closes this one
  });
});
