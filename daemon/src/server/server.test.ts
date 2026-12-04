import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createBus } from "../core/bus.ts";
import { fixedClock } from "../core/clock.ts";
import type { BusTopics, CommandHandler } from "../core/interfaces.ts";
import { Store } from "../store/index.ts";
import { createPairCode, hashToken, issueToken, listDevices, revokeDevice } from "./pairing.ts";
import { createServer } from "./server.ts";
import type { Tailnet, TailnetIdentity, TailnetSelf, TailnetWho } from "./tailnet.ts";
import type { OasisServer, ServerOptions } from "./server.ts";

const machine = { id: "mac-mini", name: "mac-mini", model: "Mac mini", version: "0.1.0", workspace_root: "/Users/h/Workspaces" };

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
async function hello(token: string) {
  const c = await connect();
  c.send({ type: "hello", token, app_version: "0.1.0" });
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

describe("pairing", () => {
  it("pairs with a 6-digit code once, stores only a hash, then hello works", async () => {
    await start();
    const { code } = createPairCode(store, { clock });
    expect(code).toMatch(/^\d{6}$/);
    const c = await connect();
    c.send({ type: "pair", code, device: "iPhone" });
    await c.waitType("paired");
    const paired = c.ofType("paired")[0] as { token: string; machine: unknown };
    expect(paired.machine).toMatchObject({ id: "mac-mini" });
    c.ws.close();

    const c2 = await hello(paired.token);
    await c2.waitType("snapshot");
    expect((c2.ofType("snapshot")[0] as { machine: { workspace_root: string } }).machine.workspace_root).toBe("/Users/h/Workspaces");
  });

  it("refuses to pair a device named like a run token (`agent:`)", async () => {
    await start();
    const { code } = createPairCode(store, { clock });
    const c = await connect();
    c.send({ type: "pair", code, device: "agent:run-1" });
    await c.waitType("error");
    expect(c.ofType("error")[0]).toMatchObject({ code: "forbidden" });
    expect(c.ofType("paired")).toEqual([]);
    expect(listDevices(store)).toEqual([]);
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

describe("hello & state frames", () => {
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
    c.send({ type: "command", id: "c1", cmd: "refresh", args: {} });
    await c.waitType("error");
    await c.until(() => c.closed, "close");
  });

  it("streams live state frames from the bus", async () => {
    await start();
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    bus.emit("state", { entity: "workspace", id: "w", value: null });
    await c.waitType("state");
    expect(c.ofType("state")[0]).toEqual({ type: "state", entity: "workspace", id: "w", value: null });
  });

  it("does not send live frames to an unauthenticated socket", async () => {
    await start();
    const c = await connect();
    bus.emit("state", { entity: "workspace", id: "w", value: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(c.frames).toHaveLength(0);
  });
});

describe("commands & reads", () => {
  function counting(): { h: CommandHandler<"workspace.archive", never>; calls: { prepare: number; apply: number } } {
    const calls = { prepare: 0, apply: 0 };
    const h: CommandHandler<"workspace.archive", never> = {
      cmd: "workspace.archive",
      async prepare() {
        calls.prepare++;
        await new Promise((r) => setTimeout(r, 30));
        return "prepared" as never;
      },
      apply(tx, args, prepared) {
        calls.apply++;
        tx.upsert("settings", "last-ws", { ws: args.workspace, prepared });
        return { archived: true };
      },
    };
    return { h, calls };
  }

  it("runs async prepare outside the transaction, then apply, then acks, and dedups by id", async () => {
    const { h, calls } = counting();
    await start({ handlers: [h as never] });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    const cmd = { type: "command", id: "dup", cmd: "workspace.archive", args: { workspace: "p" } };
    c.send(cmd);
    c.send(cmd);
    await c.waitType("ack", 2);
    expect(calls).toEqual({ prepare: 1, apply: 1 });
    expect(store.get("settings", "last-ws")).toEqual({ ws: "p", prepared: "prepared" });
  });

  it("repo and new read commands reply under their entity keys", async () => {
    await start({ reader: { read: async (cmd) => ({ cmd }) } });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "r1", cmd: "repo.overview", args: { workspace: "w", repo: "a/b" } });
    c.send({ type: "command", id: "r2", cmd: "github.repos", args: { fresh: true } });
    c.send({ type: "command", id: "r3", cmd: "fs.browse", args: { path: "~/Projects" } });
    c.send({ type: "command", id: "r4", cmd: "workspace.inspect", args: { workspace: "w" } });
    await c.waitType("state", 4);
    const ids = c.ofType("state").map((x) => `${x.entity}:${x.id}`);
    expect(ids).toEqual(expect.arrayContaining(["repo_overview:w|a/b", "github_repos:global", "host_dir:~/Projects", "workspace_inspect:w"]));
  });

  it("inbox.threads without a workspace reads under an empty workspace in the id", async () => {
    await start({ reader: { read: async (cmd) => ({ cmd }) } });
    const c = await hello(issueToken(store, "d"));
    await c.waitType("snapshot");
    c.send({ type: "command", id: "t1", cmd: "inbox.threads", args: { filter: "all" } });
    c.send({ type: "command", id: "t2", cmd: "inbox.threads", args: { workspace: "w", filter: "done", cursor: "x|y" } });
    await c.waitType("state", 2);
    const ids = c.ofType("state").map((x) => `${x.entity}:${x.id}`);
    expect(ids).toEqual(expect.arrayContaining(["inbox_threads:|all|0", "inbox_threads:w|done|x|y"]));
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
    identity: async () => ident,
  };
  const ident: TailnetIdentity = {
    owner: { login: "me@example.com", name: "Me Owner", avatar_url: "https://pics.example/me.png" },
    nodes: [
      { id: "nSelf1", name: "Mac-mini", os: "macOS", online: true, self: true, dns: "mac-mini.tail1.ts.net" },
      { id: "nBook1", name: "MacBook Pro", os: "macOS", online: true, self: false, dns: "macbook-pro.tail1.ts.net" },
      { id: "nPhone1", name: "iPhone", os: "iOS", online: true, self: false, dns: "iphone.tail1.ts.net" },
      { id: "nOld1", name: "Old iPad", os: "iOS", online: false, last_seen: "2026-12-01T10:00:00Z", self: false, dns: "old-ipad.tail1.ts.net" },
    ],
  };
  beforeEach(() => {
    who = ME;
    selfNow = SELF;
  });

  async function startTail(extra: Partial<ServerOptions> = {}) {
    await start({ tailnet: fake, tailnetPort: 0, tailnetRetryMs: 50, ...extra });
    return server.tailnetAddress!.port;
  }
  const tailConnect = async (tp: number) => new Client(`ws://127.0.0.1:${tp}`).open();
  const tailHello = async (tp: number) => {
    const c = await tailConnect(tp);
    c.send({ type: "hello", app_version: "0.1.0" });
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

  it("answers 403 for another login or browser origin", async () => {
    const tp = await startTail();
    who = { login: "other@example.com", node: "their-phone" };
    expect(await refused(tp)).toBe("403");
    who = null;
    expect(await refused(tp)).toBe("403");
    const originErr = await new Promise<string>((res) => {
      const ws = new WebSocket(`ws://127.0.0.1:${tp}`, { origin: "http://evil.example" });
      ws.on("unexpected-response", (_r, resp) => res(String(resp.statusCode)));
      ws.on("open", () => res("opened"));
      ws.on("error", (e) => res(e.message));
    });
    expect(originErr).toBe("403");
  });

  it("gives a tailnet connection state frames and runs commands as ios", async () => {
    let seen: { source?: string; device?: string } = {};
    const h: CommandHandler<"workspace.restore", never> = {
      cmd: "workspace.restore",
      apply(_tx, _args, _p, ctx) {
        seen = { source: ctx.source, device: ctx.device };
        return { restored: true };
      },
    };
    const tp = await startTail({ handlers: [h as never] });
    const c = await tailHello(tp);
    await c.waitType("snapshot");
    expect(server.appConnected).toBe(true);
    bus.emit("state", { entity: "workspace", id: "5", value: null });
    await c.waitType("state");
    c.send({ type: "command", id: "n1", cmd: "workspace.restore", args: { workspace: "p" } });
    await c.waitType("ack");
    expect(c.ofType("ack")[0]).toEqual({ type: "ack", id: "n1", ok: true, result: { restored: true } });
    expect(seen).toEqual({ source: "ios", device: "iphone-17" });
  });

  it("snapshot carries owner, devices and paired; connected follows the live connection", async () => {
    issueToken(store, "iPhone");
    issueToken(store, "agent:run1");
    const gone = issueToken(store, "Old iPad");
    revokeDevice(store, hashToken(gone));
    who = { ...ME, nodeId: "nPhone1" };
    const tp = await startTail();
    const c = await tailHello(tp);
    await c.waitType("snapshot");
    const snap = c.ofType("snapshot")[0] as { owner: unknown; devices: Record<string, unknown>[]; paired: Record<string, unknown>[] };
    expect(snap.owner).toEqual(ident.owner);
    expect(snap.devices.map((d) => [d.id, d.self, d.oasis, d.connected])).toEqual([
      ["nSelf1", true, true, false],
      ["nBook1", false, true, false],
      ["nPhone1", false, false, true],
      ["nOld1", false, false, false],
    ]);
    expect(snap.devices[0]).not.toHaveProperty("dns");
    expect(snap.devices[3]).toMatchObject({ online: false, last_seen: "2026-12-01T10:00:00Z" });
    expect(snap.paired).toEqual([{ device: "iPhone", created_at: expect.any(String) }]);
    expect(JSON.stringify(snap)).not.toContain(hashToken(gone));
  });

  it("an agent connection never counts as connected; a disconnect pushes a fresh snapshot", async () => {
    who = { ...ME, nodeId: "nPhone1" };
    const tp = await startTail();
    const agent = await hello(issueToken(store, "agent:run1"));
    const c = await tailHello(tp);
    await c.waitType("snapshot");
    const o = await tailHello(tp);
    await o.waitType("snapshot");
    // c sees a second snapshot when o connects; both come from nPhone1.
    await c.waitType("snapshot", 2);
    const connected = (f: unknown) => (f as { devices: { id: string; connected: boolean }[] }).devices.find((d) => d.id === "nPhone1")!.connected;
    expect(connected(c.ofType("snapshot").at(-1))).toBe(true);
    expect(agent.ofType("snapshot")).toHaveLength(0);
    o.ws.close();
    c.ws.close();
    const w = await tailHello(tp);
    await w.waitType("snapshot");
    w.ws.close();
    const probe = await hello(issueToken(store, "probe"));
    await probe.waitType("snapshot");
    expect(connected(probe.ofType("snapshot")[0])).toBe(false);
  });

  it("a revoke pushes a snapshot without the revoked device", async () => {
    await start();
    const a = await hello(issueToken(store, "iPhone"));
    const b = await hello(issueToken(store, "iPad"));
    await a.waitType("snapshot");
    await b.waitType("snapshot");
    a.send({ type: "command", id: "rv9", cmd: "device.revoke", args: { device: "iPhone" } });
    await b.waitType("snapshot", 2);
    expect((b.ofType("snapshot")[1] as { paired: { device: string }[] }).paired.map((p) => p.device)).toEqual(["iPad"]);
  });

  it("tailnetListen false reads the identity but binds no listener", async () => {
    await start({ tailnet: fake, tailnetPort: 0, tailnetRetryMs: 50, tailnetListen: false });
    expect(server.tailnetAddress).toBeNull();
    const c = await hello(issueToken(store, "iPhone"));
    await c.waitType("snapshot");
    expect((c.ofType("snapshot")[0] as { owner: unknown }).owner).toEqual(ident.owner);
  });

  it("waits while Tailscale is off, then binds when it comes up", async () => {
    selfNow = { ...SELF, running: false };
    await start({ tailnet: fake, tailnetPort: 0, tailnetRetryMs: 30 });
    expect(server.tailnetAddress).toBeNull();
    selfNow = SELF;
    for (let i = 0; i < 100 && !server.tailnetAddress; i++) await new Promise((r) => setTimeout(r, 20));
    expect(server.tailnetAddress).not.toBeNull();
  });
});
