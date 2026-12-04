// Terminal rules over real sockets: a fake tailnet names the caller, a fake PTY stands in for the shell.
// Random ports and temp dirs only.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { createBus } from "../core/bus.ts";
import { fixedClock } from "../core/clock.ts";
import type { BusTopics } from "../core/interfaces.ts";
import { createSettingsHandlers } from "../daemon/handlers.ts";
import { issueToken } from "../server/pairing.ts";
import { createServer, type OasisServer, type ServerOptions } from "../server/server.ts";
import type { Tailnet, TailnetWho } from "../server/tailnet.ts";
import { Store } from "../store/index.ts";
import { SCROLLBACK_BYTES, Scrollback, TerminalManager, type TerminalClient, type TerminalOptions } from "./manager.ts";
import { shellEnv, type Pty, type PtySpec } from "./pty.ts";

class FakePty implements Pty {
  pid = 1;
  input: Buffer[] = [];
  size: [number, number][] = [];
  paused = false;
  killed: string[] = [];
  private data: (d: Buffer) => void = () => {};
  private exits: ((c: number) => void)[] = [];
  constructor(readonly spec: PtySpec) {}
  onData(fn: (d: Buffer) => void) { this.data = fn; }
  onExit(fn: (c: number) => void) { this.exits.push(fn); }
  write(d: Buffer) { this.input.push(d); }
  resize(c: number, r: number) { this.size.push([c, r]); }
  pause() { this.paused = true; }
  resume() { this.paused = false; }
  kill(s: string) {
    this.killed.push(s);
    this.exit(0);
  }
  emit(s: string | Buffer) { this.data(Buffer.from(s)); }
  exit(code: number) { for (const f of this.exits.splice(0)) f(code); }
}

type F = Record<string, unknown> & { type: string };

class Client {
  frames: F[] = [];
  closed = false;
  ws: WebSocket;
  constructor(port: number) {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}`);
    this.ws.on("message", (d) => this.frames.push(JSON.parse(d.toString()) as F));
    this.ws.on("close", () => (this.closed = true));
    clients.push(this);
  }
  async hello(token?: string) {
    await new Promise((res, rej) => { this.ws.once("open", res); this.ws.once("error", rej); });
    this.send({ type: "hello", app_version: "1", ...(token ? { token } : {}) });
    await this.wait("snapshot");
    return this;
  }
  send(f: unknown) { this.ws.send(JSON.stringify(f)); }
  of(type: string) { return this.frames.filter((f) => f.type === type); }
  async until(pred: () => boolean, what: string) {
    for (let i = 0; i < 300; i++) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`timeout: ${what}`);
  }
  async wait(type: string, n = 1) {
    await this.until(() => this.of(type).length >= n, `${n} ${type}`);
    return this.of(type)[n - 1]!;
  }
  async open(workspace = "w", id = `o${this.frames.length}`) {
    const before = this.of("terminal.opened").length + this.of("terminal.denied").length;
    this.send({ type: "terminal.open", id, workspace, cols: 80, rows: 24 });
    await this.until(() => this.of("terminal.opened").length + this.of("terminal.denied").length > before, "open reply");
    return this.frames.filter((f) => f.type === "terminal.opened" || f.type === "terminal.denied").at(-1)!;
  }
  async settle() {
    // A round trip: everything sent before it was handled.
    const id = `s${Math.random()}`;
    this.send({ type: "command", id, cmd: "workspace.restore", args: { workspace: "x" } });
    await this.until(() => this.of("ack").some((a) => a.id === id), "settle");
  }
  text() { return this.of("terminal.output").map((f) => Buffer.from(f.data as string, "base64").toString()).join(""); }
}

const PHONE: TailnetWho = { login: "me@x", node: "iphone", nodeId: "nPhone" };
const OTHER: TailnetWho = { login: "me@x", node: "ipad", nodeId: "nPad" };

let dir: string;
let store: Store;
let server: OasisServer;
let manager: TerminalManager;
let port: number;
let tail: number;
let who: TailnetWho;
let ptys: FakePty[];
let log: string[];
let clients: Client[] = [];
let spawnGate: Promise<void> | null;

const tailnet: Tailnet = {
  selfInfo: async () => ({ ipv4: "127.0.0.1", ownerLogin: "me@x", hostName: "Mac", dnsName: "mac.t.ts.net", shortName: "mac", running: true }),
  whois: async () => who,
  peers: async () => [],
  identity: async () => null,
};

async function start(over: Partial<TerminalOptions> = {}, srv: Partial<ServerOptions> = {}) {
  manager = new TerminalManager({
    store,
    clock: fixedClock(),
    pollMs: 20,
    log: (l) => log.push(l),
    spawn: async (spec) => {
      await spawnGate;
      const p = new FakePty(spec);
      ptys.push(p);
      return p;
    },
    ...over,
  });
  server = createServer({
    store, bus: createBus<BusTopics>(), machine: { id: "m", name: "m", model: "Mac", version: "1" }, port: 0, tailnet, tailnetPort: 0,
    terminal: manager, handlers: createSettingsHandlers(), ...srv,
  });
  port = (await server.listen()).port;
  tail = server.tailnetAddress!.port;
}
const phone = (w = PHONE) => ((who = w), new Client(tail).hello());
function allow(w = PHONE) {
  store.setTerminalEnabled(true);
  store.requestTerminal(w.nodeId!, w.node);
  store.decideTerminalNode(w.nodeId!, "approved");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-term-"));
  mkdirSync(join(dir, "ws"));
  store = new Store({ dataDir: join(dir, "data") });
  store.upsert("workspaces", "w", { id: "w", name: "W", folder: join(dir, "ws"), repos: [], archived: false });
  store.upsert("workspaces", "gone", { id: "gone", name: "G", folder: join(dir, "missing"), repos: [], archived: false });
  ptys = [];
  log = [];
  clients = [];
  spawnGate = null;
  who = PHONE;
});
afterEach(async () => {
  for (const c of clients) c.ws.terminate();
  await manager.shutdown();
  await server.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("terminal access", () => {
  it("is off by default, and says so to the phone", async () => {
    await start();
    const c = await phone();
    expect(c.of("snapshot")[0]!.terminal).toEqual({ enabled: false, access: "none", sessions: [] });
    expect(await c.open()).toMatchObject({ type: "terminal.denied", reason: "off" });
    expect(ptys).toHaveLength(0);
    expect(store.listTerminalNodes()).toEqual([]);
    expect(log.join("\n")).toContain("deny node=nPhone");
  });

  it("denies an unapproved node, records one request, and opens after approval on the Mac", async () => {
    await start();
    store.setTerminalEnabled(true);
    const c = await phone();
    expect(await c.open()).toMatchObject({ reason: "pending" });
    expect(await c.open()).toMatchObject({ reason: "pending" });
    expect(store.listTerminalNodes()).toMatchObject([{ node: "nPhone", name: "iphone", status: "pending" }]);
    expect(log.filter((l) => l.includes(" request "))).toHaveLength(1);
    expect(ptys).toHaveLength(0);
    store.decideTerminalNode("nPhone", "approved");
    await c.until(() => c.of("state").some((s) => s.entity === "terminal" && (s.value as { access: string }).access === "approved"), "approved state");
    expect(await c.open()).toMatchObject({ type: "terminal.opened", workspace: "w", reattached: false });
    expect(ptys[0]!.spec.cwd).toBe(join(dir, "ws"));
  });

  it("a node renamed to an approved name is still not approved", async () => {
    await start();
    allow();
    const c = await phone({ login: "me@x", node: "iphone", nodeId: "nImpostor" });
    expect(await c.open()).toMatchObject({ reason: "pending" });
  });

  it("a revoked node stays denied and does not ask again", async () => {
    await start();
    allow();
    store.decideTerminalNode("nPhone", "revoked");
    const c = await phone();
    expect(await c.open()).toMatchObject({ reason: "revoked" });
    expect(store.terminalNode("nPhone")!.status).toBe("revoked");
  });

  it("denies loopback and token connections, and a tailnet node without a StableID", async () => {
    await start();
    allow();
    const tok = issueToken(store, "terminal");
    const local = await new Client(port).hello(tok);
    expect(local.of("snapshot")[0]!.terminal).toMatchObject({ access: "unavailable" });
    expect(await local.open()).toMatchObject({ reason: "not_tailnet" });
    who = PHONE;
    const mixed = await new Client(tail).hello(tok);
    expect(await mixed.open()).toMatchObject({ reason: "not_tailnet" });
    const old = await phone({ login: "me@x", node: "iphone" });
    expect(await old.open()).toMatchObject({ reason: "not_tailnet" });
    expect(ptys).toHaveLength(0);
  });

  it("needs a hello first", async () => {
    await start();
    allow();
    const c = new Client(tail);
    await new Promise((r) => c.ws.once("open", r));
    c.send({ type: "terminal.open", id: "1", workspace: "w", cols: 80, rows: 24 });
    await c.until(() => c.closed, "close");
    expect(ptys).toHaveLength(0);
  });

  it("the phone cannot turn it on or approve itself", async () => {
    await start();
    const c = await phone();
    await c.open();
    for (const [i, args] of [
      { terminal: true }, { terminal_enabled: true }, { terminal: { enabled: true }, keep_awake: "off" }, { terminal_nodes: { nPhone: "approved" } },
    ].entries()) c.send({ type: "command", id: `e${i}`, cmd: "settings.update", args });
    for (const [i, cmd] of ["terminal.on", "terminal.approve", "terminal.enable"].entries()) {
      c.send({ type: "command", id: `x${i}`, cmd, args: { node: "nPhone" } });
      c.send({ type: cmd, node: "nPhone" });
    }
    await c.settle();
    expect(store.terminalEnabled()).toBe(false);
    expect(store.listTerminalNodes()).toEqual([]);
    expect(await c.open()).toMatchObject({ reason: "off" });
    store.setTerminalEnabled(true);
    expect(await c.open()).toMatchObject({ reason: "pending" });
  });

  it("takes only a known workspace's stored folder", async () => {
    await start();
    allow();
    const c = await phone();
    expect(await c.open("/etc")).toMatchObject({ reason: "unknown_workspace" });
    expect(await c.open("gone")).toMatchObject({ reason: "unknown_workspace" });
    expect(ptys).toHaveLength(0);
  });
});

describe("terminal sessions", () => {
  it("carries input, resize and output in order", async () => {
    await start();
    allow();
    const c = await phone();
    const { terminal } = await c.open() as unknown as { terminal: string };
    expect(terminal).toMatch(/^[\w-]{43}$/);
    c.send({ type: "terminal.input", terminal, data: Buffer.from("ls\r").toString("base64") });
    c.send({ type: "terminal.resize", terminal, cols: 100, rows: 30 });
    await c.settle();
    expect(Buffer.concat(ptys[0]!.input).toString()).toBe("ls\r");
    expect(ptys[0]!.size).toEqual([[100, 30]]);
    for (let i = 0; i < 300; i++) ptys[0]!.emit(`${i},`);
    await c.wait("terminal.output", 300);
    expect(c.text()).toBe(Array.from({ length: 300 }, (_, i) => `${i},`).join(""));
    expect(c.of("terminal.output").map((f) => f.seq)).toEqual(Array.from({ length: 300 }, (_, i) => i + 1));
    ptys[0]!.exit(3);
    expect(await c.wait("terminal.exit")).toMatchObject({ terminal, reason: "exited", code: 3 });
  });

  it("revoke ends the session promptly", async () => {
    await start();
    allow();
    const c = await phone();
    const { terminal } = await c.open();
    store.decideTerminalNode("nPhone", "revoked");
    expect(await c.wait("terminal.exit")).toMatchObject({ terminal, reason: "revoked" });
    expect(ptys[0]!.killed).toContain("SIGHUP");
    expect(await c.open()).toMatchObject({ reason: "revoked" });
  });

  it("turning it off ends every session", async () => {
    await start();
    allow();
    const c = await phone();
    await c.open();
    store.setTerminalEnabled(false);
    expect(await c.wait("terminal.exit")).toMatchObject({ reason: "off" });
    expect(ptys[0]!.killed).toContain("SIGHUP");
  });

  it("drops input between a revoke and the next check", async () => {
    await start({ pollMs: 60_000 });
    allow();
    const c = await phone();
    const { terminal } = await c.open();
    store.decideTerminalNode("nPhone", "revoked");
    c.send({ type: "terminal.input", terminal, data: "cm0=" });
    expect(await c.wait("terminal.exit")).toMatchObject({ reason: "revoked" });
    expect(ptys[0]!.input).toEqual([]);
  });

  it("ends a shell whose approval went away while it started", async () => {
    let release = () => {};
    spawnGate = new Promise((r) => (release = r));
    await start();
    allow();
    const c = await phone();
    c.send({ type: "terminal.open", id: "1", workspace: "w", cols: 80, rows: 24 });
    await c.settle();
    store.decideTerminalNode("nPhone", "revoked");
    release();
    await c.until(() => ptys[0]?.killed.length === 1, "kill");
    expect(c.of("terminal.opened")).toEqual([]);
  });

  it("a foreign node cannot attach, type, or see the session", async () => {
    await start();
    allow();
    allow(OTHER);
    const a = await phone();
    const { terminal } = await a.open();
    const b = await phone(OTHER);
    expect(b.of("snapshot")[0]!.terminal).toMatchObject({ access: "approved", sessions: [] });
    b.send({ type: "terminal.attach", id: "1", terminal, cols: 80, rows: 24 });
    expect(await b.wait("terminal.denied")).toMatchObject({ reason: "not_found" });
    b.send({ type: "terminal.input", terminal, data: "cm0=" });
    b.send({ type: "terminal.close", terminal });
    await b.settle();
    ptys[0]!.emit("secret");
    await a.wait("terminal.output");
    expect(ptys[0]!.input).toEqual([]);
    expect(ptys[0]!.killed).toEqual([]);
    expect(b.of("terminal.output")).toEqual([]);
  });

  it("reattaches after a drop and replays the output", async () => {
    await start();
    allow();
    const a = await phone();
    const { terminal } = await a.open();
    ptys[0]!.emit("before\r\n");
    await a.wait("terminal.output");
    a.ws.terminate();
    await a.until(() => a.closed, "close");
    await new Promise((r) => setTimeout(r, 50));
    ptys[0]!.emit("while away\r\n");
    const b = await phone();
    expect((b.of("snapshot")[0]!.terminal as { sessions: unknown[] }).sessions).toMatchObject([{ terminal, workspace: "w" }]);
    b.send({ type: "terminal.attach", id: "1", terminal, cols: 90, rows: 20 });
    const opened = await b.wait("terminal.opened");
    expect(opened).toMatchObject({ terminal, reattached: true });
    expect(Buffer.from(opened.replay as string, "base64").toString()).toBe("before\r\nwhile away\r\n");
    expect(ptys[0]!.size).toEqual([[90, 20]]);
    ptys[0]!.emit("after");
    expect(await b.wait("terminal.output")).toMatchObject({ seq: 1 });
  });

  it("a detached session ends at the limit, an attached one does not", async () => {
    await start({ detachMs: 60 });
    allow();
    const c = await phone();
    const first = await c.open();
    await c.open();
    c.send({ type: "terminal.detach", terminal: first.terminal });
    await c.until(() => ptys[0]!.killed.length > 0, "detached end");
    expect(ptys[1]!.killed).toEqual([]);
    expect(log.some((l) => l.includes("reason=detached"))).toBe(true);
  });

  it("a phone that stops answering pings is detached", async () => {
    await start({}, { terminalPingMs: 40 });
    allow();
    const c = await phone();
    await c.open();
    (c.ws as unknown as { _receiver: { removeAllListeners(e: string): void } })._receiver.removeAllListeners("ping");
    await c.until(() => c.closed, "terminate");
    expect(ptys[0]!.killed).toEqual([]);
  });

  it("limits the sessions per Mac", async () => {
    await start();
    allow();
    const c = await phone();
    for (let i = 0; i < 4; i++) expect(await c.open()).toMatchObject({ type: "terminal.opened" });
    expect(await c.open()).toMatchObject({ reason: "limit" });
    ptys[0]!.exit(0);
    await c.wait("terminal.exit");
    expect(await c.open()).toMatchObject({ type: "terminal.opened" });
  });

  it("limits sessions that are still starting", async () => {
    let release = () => {};
    spawnGate = new Promise((r) => (release = r));
    await start();
    allow();
    const c = await phone();
    for (let i = 0; i < 6; i++) c.send({ type: "terminal.open", id: `p${i}`, workspace: "w", cols: 80, rows: 24 });
    await c.wait("terminal.denied", 2);
    release();
    await c.wait("terminal.opened", 4);
    expect(ptys).toHaveLength(4);
  });

  it("refuses bad sizes and oversized input", async () => {
    await start();
    allow();
    const c = await phone();
    c.send({ type: "terminal.open", id: "1", workspace: "w", cols: 9999, rows: 24 });
    expect(await c.wait("error")).toMatchObject({ code: "bad_frame" });
    const { terminal } = await c.open();
    c.send({ type: "terminal.input", terminal, data: Buffer.alloc(70_000).toString("base64") });
    await c.wait("error", 2);
    expect(ptys[0]!.input).toEqual([]);
  });

  it("a broken PTY only disables the terminal", async () => {
    await start({ spawn: async () => { throw new Error("no native module"); } });
    allow();
    const c = await phone();
    expect(await c.open()).toMatchObject({ reason: "unavailable" });
    await c.settle();
    expect(log.some((l) => l.includes("no native module"))).toBe(true);
  });

  it("shutdown ends every session", async () => {
    await start();
    allow();
    const c = await phone();
    await c.open();
    await manager.shutdown();
    expect(await c.wait("terminal.exit")).toMatchObject({ reason: "shutdown" });
    expect(ptys[0]!.killed).toContain("SIGHUP");
    expect(await c.open()).toMatchObject({ reason: "unavailable" });
  });

  it("never logs input or output", async () => {
    await start();
    allow();
    const c = await phone();
    const { terminal } = await c.open();
    c.send({ type: "terminal.input", terminal, data: Buffer.from("hunter2").toString("base64") });
    ptys[0]!.emit("topsecret");
    await c.wait("terminal.output");
    c.send({ type: "terminal.close", terminal });
    await c.wait("terminal.exit");
    const all = log.join("\n");
    expect(all).toContain('start node=nPhone name="iphone" workspace="w"');
    expect(all).toContain("reason=closed");
    for (const s of ["hunter2", "topsecret", Buffer.from("hunter2").toString("base64"), String(terminal)]) expect(all).not.toContain(s);
  });
});

describe("flow control", () => {
  it("pauses the PTY while the socket is full, and reads on when it drains", async () => {
    await start();
    allow();
    let queued = 0;
    const sent: unknown[] = [];
    const c: TerminalClient = { peer: { id: "nPhone", name: "iphone" }, send: (f) => void sent.push(f), buffered: () => queued, isOpen: () => true };
    manager.handle(c, { type: "terminal.open", id: "1", workspace: "w", cols: 80, rows: 24 });
    for (let i = 0; i < 100 && sent.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    queued = 1024 * 1024;
    ptys[0]!.emit("x");
    expect(ptys[0]!.paused).toBe(true);
    queued = 0;
    for (let i = 0; i < 100 && ptys[0]!.paused; i++) await new Promise((r) => setTimeout(r, 5));
    expect(ptys[0]!.paused).toBe(false);
    queued = 1024 * 1024;
    ptys[0]!.emit("x");
    manager.gone(c);
    expect(ptys[0]!.paused).toBe(false);
  });

  it("scrollback keeps the newest bytes and no more", () => {
    const s = new Scrollback();
    for (let i = 0; i < 60_000; i++) s.push(Buffer.from(`line ${i}\n`));
    const out = s.read();
    expect(out.length).toBeLessThanOrEqual(SCROLLBACK_BYTES);
    expect(out.length).toBeGreaterThan(SCROLLBACK_BYTES - 64);
    const lines = out.toString().trimEnd().split("\n");
    expect(lines.at(-1)).toBe("line 59999");
    lines.forEach((l, i) => expect(l).toBe(`line ${60_000 - lines.length + i}`));
    const big = new Scrollback(8);
    big.push(Buffer.from("ab"));
    big.push(Buffer.from("0123456789abc"));
    expect(big.read().toString()).toBe("56789abc");
  });
});

describe("shell environment", () => {
  it("leaves the daemon's own variables out", () => {
    const env = shellEnv({ PATH: "/a", OASIS_HOME: "/x", GH_TOKEN: "t", LANG: "nb_NO.UTF-8" }, { username: "me", homedir: "/Users/me", shell: "/bin/zsh" });
    expect(env).toMatchObject({ PATH: "/a", HOME: "/Users/me", USER: "me", SHELL: "/bin/zsh", TERM: "xterm-256color", LANG: "nb_NO.UTF-8" });
    expect(Object.keys(env)).not.toContain("OASIS_HOME");
    expect(Object.keys(env)).not.toContain("GH_TOKEN");
  });
});
