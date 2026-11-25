import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { LogEvent } from "../contract/index.ts";
import { createBus } from "../core/bus.ts";
import { fixedClock } from "../core/clock.ts";
import type { BusTopics, CommandHandler } from "../core/interfaces.ts";
import { Store } from "../store/index.ts";
import { createPairCode, issueToken, listDevices, revokeDevice } from "./pairing.ts";
import { createServer } from "./server.ts";
import type { Tailnet, TailnetSelf, TailnetWho } from "./tailnet.ts";
import type { OasisServer, ServerOptions } from "./server.ts";

const machine = { id: "mac-mini", name: "mac-mini", model: "Mac mini", version: "0.1.0" };

let dir: string;
let store: Store;
let bus: ReturnType<typeof createBus<BusTopics>>;
let clock: ReturnType<typeof fixedClock>;
let server: OasisServer;
let port: number;
let clients: Client[] = [];

class Client {
  frames: Record<string, unknown>[] = [];
  closed = false;
  closeCode = 0;
  ws: WebSocket;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on("message", (d, isBinary) => {
      if (!isBinary) this.frames.push(JSON.parse(d.toString()));
    });
    this.ws.on("close", (code) => {
      this.closed = true;
      this.closeCode = code;
    });
    clients.push(this);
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
  bin(b: Uint8Array) {
    this.ws.send(b, { binary: true });
  }
  async until(pred: () => boolean, what: string) {
    for (let i = 0; i < 200; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timeout waiting for ${what}; frames: ${JSON.stringify(this.frames).slice(0, 500)}`);
  }
  ofType(t: string) {
    return this.frames.filter((f) => f.type === t);
  }
  waitType(t: string, n = 1) {
    return this.until(() => this.ofType(t).length >= n, `${n} ${t}`);
  }
}

async function start(extra: Partial<ServerOptions> = {}) {
  server = createServer({ store, bus, machine, port: 0, clock, ...extra });
  port = (await server.listen()).port;
}
const connect = () => new Client(`ws://127.0.0.1:${port}`).open();
async function hello(token: string, cursors: Record<string, number> = {}) {
  const c = await connect();
  c.send({ type: "hello", token, app_version: "0.1.0", cursors });
  return c;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-server-"));
  clock = fixedClock();
  store = new Store({ dataDir: dir, clock });
  bus = createBus<BusTopics>();
});
afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  clients = [];
  await server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const msg = (text: string) => ({ type: "user_message" as const, source: "ios", text });

describe("pairing", () => {
  it("pairs with a 6-digit code once, stores only a hash, then hello works", async () => {
    await start();
    const { code } = createPairCode(store, { clock });
    expect(code).toMatch(/^\d{6}$/);
    const c = await connect();
    c.send({ type: "pair", code, device: "iPhone" });
    await c.waitType("paired");
    const paired = c.ofType("paired")[0] as { token: string; machine: unknown };
    expect(paired.machine).toEqual({ id: "mac-mini", model: "Mac mini", version: "0.1.0" });
    const rows = listDevices(store);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.device).toBe("iPhone");
    expect(JSON.stringify(rows)).not.toContain(paired.token);

    c.send({ type: "pair", code, device: "again" });
    await c.waitType("error");
    expect(c.ofType("error")[0]).toMatchObject({ code: "bad_code" });

    c.send({ type: "hello", token: paired.token, app_version: "0.1.0", cursors: {} });
    await c.waitType("snapshot");
  });

  it("rejects wrong and expired codes", async () => {
    await start();
    const { code } = createPairCode(store, { clock, ttlMs: 1000 });
    clock.advance(2000);
    const c = await connect();
    c.send({ type: "pair", code, device: "x" });
    await c.waitType("error");
    expect(c.ofType("error")[0]).toMatchObject({ code: "bad_code" });
    expect(listDevices(store)).toHaveLength(0);
  });

  it("closes the connection after repeated bad codes", async () => {
    await start({ maxBadCodesPerConnection: 2 });
    const c = await connect();
    c.send({ type: "pair", code: "000000", device: "x" });
    c.send({ type: "pair", code: "000001", device: "x" });
    await c.until(() => c.closed, "close");
  });

  it("many bad codes across connections do not void a valid code", async () => {
    await start();
    const { code } = createPairCode(store, { clock });
    for (let i = 0; i < 4; i++) {
      const bad = await connect();
      bad.send({ type: "pair", code: `00000${i}`, device: "x" });
      bad.send({ type: "pair", code: `10000${i}`, device: "x" });
      await bad.waitType("error", 2);
    }
    const c = await connect();
    c.send({ type: "pair", code, device: "iPhone" });
    await c.waitType("paired");
  });

  it("refuses a WebSocket upgrade that carries an Origin header", async () => {
    await start();
    const err = await new Promise<Error>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "http://evil.example" });
      ws.on("error", res);
      ws.on("open", () => res(new Error("opened")));
    });
    expect(err.message).not.toBe("opened");
    const ok = await connect();
    expect(ok.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("revoke by prefix drops the token and live sockets", async () => {
    await start();
    const token = issueToken(store, "iPhone");
    const c = await hello(token);
    await c.waitType("snapshot");
    const hash = revokeDevice(store, listDevices(store)[0]!.hash.slice(0, 8));
    server.dropToken(hash);
    await c.until(() => c.closed, "close");
    const c2 = await hello(token);
    await c2.waitType("error");
    expect(c2.ofType("error")[0]).toMatchObject({ code: "unpaired" });
  });
});

describe("device.revoke", () => {
  it("revokes the caller's token, acks, and closes all its connections", async () => {
    await start();
    const token = issueToken(store, "iPhone");
    const other = issueToken(store, "iPad");
    const a = await hello(token);
    const b = await hello(token);
    const o = await hello(other);
    await a.waitType("snapshot");
    await b.waitType("snapshot");
    await o.waitType("snapshot");
    a.send({ type: "command", id: "rv1", cmd: "device.revoke", args: { device: "iPhone" } });
    await a.waitType("ack");
    expect(a.ofType("ack")[0]).toEqual({ type: "ack", id: "rv1", ok: true });
    await a.until(() => a.closed, "close a");
    await b.until(() => b.closed, "close b");
    expect(o.closed).toBe(false);
    expect(listDevices(store).filter((d) => d.revoked_at === null)).toHaveLength(1);
    const again = await hello(token);
    await again.waitType("error");
    expect(again.ofType("error")[0]).toMatchObject({ code: "unpaired" });
  });
});

describe("hello", () => {
  it("bad token gets error unpaired and close", async () => {
    await start();
    const c = await hello("nope");
    await c.waitType("error");
    expect(c.ofType("error")[0]).toMatchObject({ code: "unpaired" });
    await c.until(() => c.closed, "close");
    expect(c.ofType("snapshot")).toHaveLength(0);
  });

  it("a command before hello is refused", async () => {
    await start();
    const c = await connect();
    c.send({ type: "command", id: "c1", cmd: "task.stop", args: { task: 1 } });
    await c.waitType("error");
    await c.until(() => c.closed, "close");
  });

  it("sends the snapshot from state tables, then replays above each cursor, oldest first", async () => {
    store.upsert("workspaces", "cadence", { id: "cadence", name: "Cadence", folder: "/w", repos: [], memory: [], agent_provider: "deepseek", worker_provider: "claude-code", archived: false });
    store.upsert("repos", "o/cadence", { id: "o/cadence", workspace: "cadence", path: "/w/c", check: null, default_branch: "main" }, "cadence");
    store.upsert("tasks", "14", { id: 14, workspace: "cadence", title: "t" }, "cadence");
    for (const t of ["a", "b", "c"]) store.appendEvent("agent:cadence", msg(t));
    for (const t of ["x", "y"]) store.appendEvent("worker:14", { type: "message", role: "assistant", text: t });
    await start();
    const token = issueToken(store, "iPhone");
    const c = await hello(token, { "agent:cadence": 1, "worker:14": 1 });
    await c.waitType("event", 3);
    expect(c.frames[0]!.type).toBe("snapshot");
    const snap = c.frames[0] as { machine: unknown; workspaces: { repos: unknown[] }[]; tasks: unknown[]; settings: unknown; usage: unknown };
    expect(snap.machine).toEqual({ id: "mac-mini", name: "mac-mini", version: "0.1.0", started_at: clock.now().toISOString() });
    expect(snap.workspaces[0]!.repos).toHaveLength(1);
    expect(snap.tasks).toHaveLength(1);
    expect(snap.settings).toMatchObject({ pushback: "balanced" });
    expect(snap.usage).toMatchObject({ billing: "api" });
    const evs = c.ofType("event").map((f) => (f.event as LogEvent));
    const per = (s: string) => evs.filter((e) => e.session === s).map((e) => e.seq);
    expect(per("agent:cadence")).toEqual([2, 3]);
    expect(per("worker:14")).toEqual([2]);
  });

  it("replays all events for a session missing from the cursors", async () => {
    store.appendEvent("agent:a", msg("1"));
    store.appendEvent("agent:a", msg("2"));
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("event", 2);
    expect(c.ofType("event").map((f) => (f.event as LogEvent).seq)).toEqual([1, 2]);
  });

  it("streams live event and state frames from the bus", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    const line = store.appendEvent("agent:a", msg("live"));
    bus.emit("event", line);
    bus.emit("state", { entity: "task", id: "5", value: null });
    await c.waitType("event");
    await c.waitType("state");
    expect((c.ofType("event")[0]!.event as LogEvent).seq).toBe(1);
    expect(c.ofType("state")[0]).toEqual({ type: "state", entity: "task", id: "5", value: null });
  });

  it("does not send live frames to an unauthenticated socket", async () => {
    await start();
    const c = await connect();
    bus.emit("state", { entity: "task", id: "5", value: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(c.frames).toHaveLength(0);
  });
});

describe("commands", () => {
  function counting(): { h: CommandHandler<"task.note", never>; calls: { prepare: number; apply: number } } {
    const calls = { prepare: 0, apply: 0 };
    const h: CommandHandler<"task.note", never> = {
      cmd: "task.note",
      async prepare() {
        calls.prepare++;
        await new Promise((r) => setTimeout(r, 30));
        return "prepared" as never;
      },
      apply(tx, args, prepared) {
        calls.apply++;
        tx.upsert("settings", "last-note", { text: args.text, prepared });
        return { noted: true };
      },
    };
    return { h, calls };
  }

  it("runs async prepare outside the transaction, then apply, then acks", async () => {
    const { h, calls } = counting();
    await start({ handlers: [h as never] });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "n1", cmd: "task.note", args: { task: 1, text: "hi" } });
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toEqual({ type: "ack", id: "n1", ok: true, result: { noted: true } });
    expect(calls).toEqual({ prepare: 1, apply: 1 });
    expect(store.get("settings", "last-note")).toEqual({ text: "hi", prepared: "prepared" });
  });

  it("de-dups by id: repeats ack again and run nothing, even when concurrent", async () => {
    const { h, calls } = counting();
    await start({ handlers: [h as never] });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    const cmd = { type: "command", id: "dup", cmd: "task.note", args: { task: 1, text: "hi" } };
    c.send(cmd);
    c.send(cmd);
    await c.waitType("ack", 2);
    c.send(cmd);
    await c.waitType("ack", 3);
    expect(c.ofType("ack").every((a) => a.id === "dup" && a.ok === true)).toBe(true);
    expect(calls).toEqual({ prepare: 1, apply: 1 });
  });

  it("unknown or invalid command acks ok:false with its id", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "u1", cmd: "task.stop", args: { task: 1 } });
    c.send({ type: "command", id: "u2", cmd: "nope", args: {} });
    await c.waitType("ack", 2);
    const acks = c.ofType("ack");
    const by = (id: string) => acks.find((a) => a.id === id);
    expect(by("u1")).toMatchObject({ ok: false, error: expect.stringContaining("unknown command") });
    expect(by("u2")).toMatchObject({ ok: false });
  });

  it("a throwing handler acks ok:false and leaves the id free to retry", async () => {
    let fail = true;
    const h: CommandHandler<"task.stop", never> = {
      cmd: "task.stop",
      apply() {
        if (fail) throw new Error("boom");
        return null;
      },
    };
    await start({ handlers: [h as never] });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    const cmd = { type: "command", id: "r1", cmd: "task.stop", args: { task: 1 } };
    c.send(cmd);
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toMatchObject({ ok: false, error: "boom" });
    fail = false;
    c.send(cmd);
    await c.waitType("ack", 2);
    expect(c.ofType("ack")[1]).toMatchObject({ ok: true });
  });

  it("read commands reply with a state frame from the reader", async () => {
    await start({
      reader: { read: async (cmd, args) => ({ cmd, args }) },
    });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "d1", cmd: "pr.diff", args: { pr: 7 } });
    c.send({ type: "command", id: "d2", cmd: "task.transcript", args: { task: 14 } });
    await c.waitType("state", 2);
    const states = c.ofType("state");
    expect(states).toContainEqual({ type: "state", entity: "pr_diff", id: "7", value: { cmd: "pr.diff", args: { pr: 7 } } });
    expect(states).toContainEqual({ type: "state", entity: "transcript", id: "14", value: { cmd: "task.transcript", args: { task: 14 } } });
    expect(c.ofType("ack")).toHaveLength(2);
  });

  it("repo reads reply under their entity keys", async () => {
    await start({ reader: { read: async (cmd) => ({ cmd }) } });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "r1", cmd: "repo.overview", args: { workspace: "w", repo: "a/b" } });
    c.send({ type: "command", id: "r2", cmd: "repo.prs", args: { workspace: "w", repo: "a/b", state: "merged", cursor: "20" } });
    c.send({ type: "command", id: "r3", cmd: "pr.view", args: { workspace: "w", repo: "a/b", number: 8 } });
    await c.waitType("state", 3);
    const ids = c.ofType("state").map((x) => `${x.entity}:${x.id}`);
    expect(ids).toEqual(expect.arrayContaining(["repo_overview:w|a/b", "repo_prs:w|a/b|merged|20", "gh_pr:w|a/b|8"]));
  });

  it("read command without a reader acks ok:false", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "d1", cmd: "evidence.get", args: { pr: 7 } });
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toMatchObject({ ok: false });
  });
});

describe("attachment.upload", () => {
  const up = (id: string) => ({ type: "command", id: `cmd-${id}`, cmd: "attachment.upload", args: { id, name: "a.png", type: "image/png" } });

  it("writes chunks to the data dir by id and acks at the end", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("att1"));
    c.bin(Buffer.from("hello "));
    c.bin(Buffer.from("world"));
    c.bin(new Uint8Array(0));
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toEqual({ type: "ack", id: "cmd-att1", ok: true });
    expect(readFileSync(join(dir, "attachments", "att1"), "utf8")).toBe("hello world");
    expect(JSON.parse(readFileSync(join(dir, "attachments", "att1.json"), "utf8"))).toMatchObject({ name: "a.png", type: "image/png", bytes: 11 });
  });

  it("ends at the next text frame, and a repeated command id is not rewritten", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("att2"));
    c.bin(Buffer.from("first"));
    c.send(up("att2"));
    await c.waitType("ack", 2);
    c.bin(Buffer.from("SECOND"));
    c.bin(new Uint8Array(0));
    await new Promise((r) => setTimeout(r, 50));
    expect(readFileSync(join(dir, "attachments", "att2"), "utf8")).toBe("first");
  });

  it("rejects an unsafe id", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("../evil"));
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toMatchObject({ ok: false });
  });

  it("rejects an oversized upload", async () => {
    await start({ maxAttachmentBytes: 4 });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("big"));
    c.bin(Buffer.from("too many bytes"));
    c.bin(new Uint8Array(0));
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toMatchObject({ ok: false, error: "attachment too large (max 4 bytes)" });
  });

  it("refuses an id that already exists and keeps the first file", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("dupfile"));
    c.bin(Buffer.from("one"));
    c.bin(new Uint8Array(0));
    await c.waitType("ack");
    c.send({ ...up("dupfile"), id: "cmd-other" });
    await c.waitType("ack", 2);
    expect(c.ofType("ack")[1]).toMatchObject({ id: "cmd-other", ok: false, error: "attachment id already exists" });
    expect(readFileSync(join(dir, "attachments", "dupfile"), "utf8")).toBe("one");
  });

  it("over the cap: ack ok:false and no temp file left", async () => {
    await start({ maxAttachmentBytes: 4 });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("cap"));
    c.bin(Buffer.from("123"));
    c.bin(Buffer.from("456"));
    c.bin(new Uint8Array(0));
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toMatchObject({ ok: false, error: "attachment too large (max 4 bytes)" });
    expect(existsSync(join(dir, "attachments", "cap"))).toBe(false);
    expect(readdirSync(join(dir, "attachments"))).toEqual([]);
  });

  it("streams to a temp file that is gone after the rename", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send(up("tmpcheck"));
    c.bin(Buffer.from("abc"));
    await c.until(() => existsSync(join(dir, "attachments")) && readdirSync(join(dir, "attachments")).some((n) => n.endsWith(".part")), "temp file");
    c.bin(new Uint8Array(0));
    await c.waitType("ack");
    expect(readdirSync(join(dir, "attachments")).sort()).toEqual(["tmpcheck", "tmpcheck.json"]);
  });
});

describe("tailnet login", () => {
  const SELF: TailnetSelf = { ipv4: "127.0.0.1", ownerLogin: "me@example.com", hostName: "Mac-mini", dnsName: "mac-mini.tail1.ts.net", shortName: "mac-mini", running: true };
  const ME: TailnetWho = { login: "me@example.com", node: "iphone-17" };
  const peer = { name: "MacBook Pro", host: "macbook-pro", dns: "macbook-pro.tail1.ts.net" };
  let who: TailnetWho | null;
  let selfNow: TailnetSelf | null;
  const fake: Tailnet = {
    selfInfo: async () => selfNow,
    whois: async () => who,
    peers: async () => [peer],
  };
  beforeEach(() => {
    who = ME;
    selfNow = SELF;
  });

  /** A tailnet-side client: the fake listens on 127.0.0.1 with its own port. */
  async function startTail(extra: Partial<ServerOptions> = {}) {
    await start({ tailnet: fake, tailnetPort: 0, tailnetRetryMs: 50, ...extra });
    return server.tailnetAddress!.port;
  }
  const tailConnect = async (tp: number) => new Client(`ws://127.0.0.1:${tp}`).open();
  const tailHello = async (tp: number) => {
    const c = await tailConnect(tp);
    c.send({ type: "hello", app_version: "0.1.0", cursors: {} });
    return c;
  };
  const refused = (tp: number) =>
    new Promise<string>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${tp}`);
      ws.on("unexpected-response", (_r, resp) => res(String(resp.statusCode)));
      ws.on("error", (e) => res(e.message));
      ws.on("open", () => res("opened"));
    });

  it("accepts a tokenless hello from the owner; snapshot has host and peers", async () => {
    const tp = await startTail();
    const c = await tailHello(tp);
    await c.waitType("snapshot");
    const snap = c.ofType("snapshot")[0] as { machine: { id: string; host: string }; peers: unknown[] };
    expect(snap.machine).toMatchObject({ id: "mac-mini", host: "mac-mini" });
    expect(snap.peers).toEqual([peer]);
  });

  it("answers 403 for another login", async () => {
    const tp = await startTail();
    who = { login: "other@example.com", node: "their-phone" };
    expect(await refused(tp)).toBe("403");
    who = null;
    expect(await refused(tp)).toBe("403");
  });

  it("answers 403 to a browser Origin even from the owner", async () => {
    const tp = await startTail();
    const err = await new Promise<string>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${tp}`, { origin: "http://evil.example" });
      ws.on("unexpected-response", (_r, resp) => res(String(resp.statusCode)));
      ws.on("open", () => res("opened"));
      ws.on("error", (e) => res(e.message));
    });
    expect(err).toBe("403");
  });

  it("still refuses a tokenless hello on loopback", async () => {
    await startTail();
    const c = await connect();
    c.send({ type: "hello", app_version: "0.1.0", cursors: {} });
    await c.waitType("error");
    expect(c.ofType("error")[0]).toMatchObject({ code: "unpaired" });
    await c.until(() => c.closed, "close");
  });

  it("gives a tailnet connection events and state, and lets it run commands as ios", async () => {
    let seen: { source?: string; device?: string } = {};
    const h: CommandHandler<"task.note", never> = {
      cmd: "task.note",
      apply(_tx, _args, _p, ctx) {
        seen = { source: ctx.source, device: ctx.device };
        return { noted: true };
      },
    };
    const tp = await startTail({ handlers: [h as never] });
    const c = await tailHello(tp);
    await c.waitType("snapshot");
    expect(server.appConnected).toBe(true);
    bus.emit("event", store.appendEvent("agent:a", msg("live")));
    bus.emit("state", { entity: "task", id: "5", value: null });
    await c.waitType("event");
    await c.waitType("state");
    c.send({ type: "command", id: "n1", cmd: "task.note", args: { task: 1, text: "hi" } });
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toEqual({ type: "ack", id: "n1", ok: true, result: { noted: true } });
    expect(seen).toEqual({ source: "ios", device: "iphone-17" });
  });

  it("refuses commands before hello", async () => {
    const tp = await startTail();
    const c = await tailConnect(tp);
    c.send({ type: "command", id: "x1", cmd: "task.stop", args: { task: 1 } });
    await c.waitType("error");
    expect(c.ofType("error")[0]).toMatchObject({ code: "unpaired" });
  });

  it("device.revoke on a tailnet connection says to remove the device from the tailnet", async () => {
    const tp = await startTail();
    const c = await tailHello(tp);
    await c.waitType("snapshot");
    c.send({ type: "command", id: "rv", cmd: "device.revoke", args: { device: "iphone-17" } });
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toEqual({ type: "ack", id: "rv", ok: false, error: "remove the device from your tailnet" });
  });

  it("a token still works on the tailnet listener", async () => {
    const tp = await startTail();
    const c = await tailConnect(tp);
    c.send({ type: "hello", token: issueToken(store, "iPhone"), app_version: "0.1.0", cursors: {} });
    await c.waitType("snapshot");
  });

  it("waits while Tailscale is off, then binds when it comes up", async () => {
    selfNow = { ...SELF, running: false };
    await start({ tailnet: fake, tailnetPort: 0, tailnetRetryMs: 30 });
    expect(server.tailnetAddress).toBeNull();
    selfNow = SELF;
    for (let i = 0; i < 100 && !server.tailnetAddress; i++) await new Promise((r) => setTimeout(r, 20));
    expect(server.tailnetAddress).not.toBeNull();
  });

  it("snapshot has empty peers and no tailnet when none is configured", async () => {
    await start();
    expect(server.tailnetAddress).toBeNull();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    expect((c.ofType("snapshot")[0] as { peers: unknown[] }).peers).toEqual([]);
  });
});
