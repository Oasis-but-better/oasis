// WebSocket server. Binds 127.0.0.1 (token login) and the Mac's Tailscale IPv4 (the tailnet is the login).
// Tailnet connections: WireGuard authenticates the remote IP, `tailscale whois` names its user, and only the
// owner of this Mac's Tailscale user is let in. Loopback still needs a token.

import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import type { RawData } from "ws";
import type {
  AckFrame, ClientFrame, CommandName, GithubAccount, HelloFrame, KeepAwakeState, MachineStatus, ReadinessCheck, ServerFrame, StateFrame, Thread, ToolStatus, TypedCommandFrame, WorkerCliStatus,
} from "../contract/index.ts";
import { parseClientFrame } from "../contract/index.ts";
import { systemClock } from "../core/clock.ts";
import { CommandRefused } from "../core/refusal.ts";
import type { Bus, Clock, CommandContext, CommandHandler } from "../core/interfaces.ts";
import type { Store } from "../store/index.ts";
import type { TerminalClient, TerminalManager } from "../terminal/manager.ts";
import { consumePairCode, hashToken, issueToken, revokeDevice } from "./pairing.ts";
import { buildSnapshot } from "./snapshot.ts";
import type { MachineInfo } from "./snapshot.ts";
import type { Tailnet, TailnetIdentity, TailnetPeer, TailnetSelf, TailnetWho } from "./tailnet.ts";

export const READ_COMMANDS = [
  "repo.overview", "repo.prs", "pr.view", "github.repos", "fs.browse", "fs.list", "fs.read", "repo.graph", "repo.commit", "workspace.inspect", "workspace.status",
  "inbox.threads", "inbox.thread", "inbox.session", "inbox.search", "blob.read",
] as const;
export type ReadCommandName = (typeof READ_COMMANDS)[number];

/** Answers read commands. The returned value becomes the `state` frame's `value`. */
export interface ReadCommandReader {
  read(cmd: ReadCommandName, args: unknown): Promise<unknown>;
}

const READ_ENTITY = {
  "repo.overview": "repo_overview",
  "repo.prs": "repo_prs",
  "pr.view": "gh_pr",
  "github.repos": "github_repos",
  "fs.browse": "host_dir",
  "fs.list": "fs_dir",
  "fs.read": "fs_file",
  "repo.graph": "repo_graph",
  "repo.commit": "repo_commit",
  "workspace.inspect": "workspace_inspect",
  "workspace.status": "workspace_status",
  "inbox.threads": "inbox_threads",
  "inbox.thread": "inbox_thread",
  "inbox.session": "inbox_session",
  "inbox.search": "inbox_search",
  "blob.read": "blob",
} as const;

function readId(cmd: ReadCommandName, args: unknown): string {
  const a = args as { workspace?: string; repo?: string; state?: string; cursor?: string; number?: number; path?: string; offset?: number; sha?: string; thread?: string; filter?: string; sha256?: string; query?: string; limit?: number };
  switch (cmd) {
    case "github.repos": return "global";
    case "fs.browse": return a.path ?? "";
    case "workspace.inspect":
    case "workspace.status": return a.workspace ?? "";
    case "repo.overview": return `${a.workspace}|${a.repo}`;
    case "repo.prs": return `${a.workspace}|${a.repo}|${a.state}|${a.cursor ?? "0"}`;
    case "pr.view": return `${a.workspace}|${a.repo}|${a.number}`;
    case "fs.list": return `${a.workspace}|${a.path}`;
    case "fs.read": return `${a.workspace}|${a.path}|${a.offset ?? 0}`;
    case "repo.graph": return `${a.workspace}|${a.repo}|${a.cursor ?? "0"}`;
    case "repo.commit": return `${a.workspace}|${a.repo}|${a.sha}`;
    case "inbox.threads": return `${a.workspace ?? ""}|${a.filter}|${a.cursor ?? "0"}`;
    case "inbox.thread":
    case "inbox.session": return a.thread ?? "";
    case "inbox.search": return `${a.workspace ?? ""}|${a.query ?? ""}|${a.limit ?? 0}`;
    case "blob.read": return `${a.sha256}|${a.offset ?? 0}`;
  }
}

export interface ServerOptions {
  store: Store;
  bus: Bus;
  machine: MachineInfo;
  port?: number;
  clock?: Clock;
  handlers?: readonly CommandHandler<CommandName, never>[];
  reader?: ReadCommandReader;
  workerClis?: () => WorkerCliStatus[];
  tools?: () => ToolStatus[];
  readiness?: () => ReadinessCheck[];
  keepAwake?: () => KeepAwakeState | undefined;
  machineStatus?: () => MachineStatus | undefined;
  /** Threads for the snapshot (not done, plus done in the last 7 days). */
  threads?: () => Thread[];
  githubLogin?: () => string | undefined;
  githubAccounts?: () => GithubAccount[] | undefined;
  terminal?: TerminalManager;
  /** How often a connection with an open terminal must answer a ping. */
  terminalPingMs?: number;
  tailnet?: Tailnet;
  /** False reads the tailnet identity without binding a tailnet listener (the dev daemon). Default true. */
  tailnetListen?: boolean;
  tailnetPort?: number;
  tailnetRetryMs?: number;
  maxBadCodesPerConnection?: number;
}

export interface OasisServer {
  listen(): Promise<{ host: string; port: number }>;
  readonly tailnetAddress: { host: string; port: number } | null;
  close(): Promise<void>;
  register(handler: CommandHandler<CommandName, never>): void;
  dropToken(hash: string): void;
  readonly connectionCount: number;
  readonly appConnected: boolean;
}

interface Conn {
  ws: WebSocket;
  tokenHash: string | null;
  authed: boolean;
  /** Logged in with a run token (`agent:<run>`): gets no snapshot and no state frames, and may send only `agent.*`. */
  agent: boolean;
  tailnet: TailnetWho | null;
  badCodes: number;
  /** Answered the last ping. */
  alive: boolean;
  term: TerminalClient;
}

export function createServer(opts: ServerOptions): OasisServer {
  const { store, bus } = opts;
  const clock = opts.clock ?? systemClock;
  const maxBadPer = opts.maxBadCodesPerConnection ?? 3;
  const handlers = new Map<string, CommandHandler<CommandName, never>>();
  for (const h of opts.handlers ?? []) handlers.set(h.cmd, h);
  const inflight = new Map<string, Promise<AckFrame>>();
  const conns = new Set<Conn>();
  let wss: WebSocketServer | null = null;
  let tailWss: { s: WebSocketServer; host: string } | null = null;
  let tailTimer: ReturnType<typeof setInterval> | null = null;
  let tailBusy = false;
  let closed = false;
  const startedAt = clock.now().toISOString();
  let self: TailnetSelf | null = null;
  let peers: TailnetPeer[] = [];
  let identity: TailnetIdentity | null = null;
  let loopPort = 0;
  let unsubs: (() => void)[] = [];
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const send = (c: Conn, f: ServerFrame) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(f));
  };
  const fail = (c: Conn, code: string, message?: string, close = false) => {
    send(c, { type: "error", code, ...(message ? { message } : {}) });
    if (close) c.ws.close(code === "unpaired" ? 4401 : 1008, code);
  };
  const ctx = (source?: string, device?: string): Omit<CommandContext, "tx"> => ({
    store, clock, bus, ...(source ? { source } : {}), ...(device ? { device } : {}),
  });
  const sourceOf = (c: Conn): string => (c.agent ? "agent" : c.tokenHash && store.tokenDevice(c.tokenHash) === "terminal" ? "tui" : "ios");
  const snapshot = (c: Conn) => {
    const base = { ...opts.machine, started_at: startedAt };
    const tailnetDomain = self?.running ? self.dnsName.replace(/\.$/, "").split(".").slice(1).join(".") : "";
    const machine = self?.shortName
      ? { ...base, host: self.shortName, ...(self.hostName ? { name: self.hostName } : {}), ...(tailnetDomain ? { tailnet: tailnetDomain } : {}) }
      : base;
    const here = new Set<string>();
    for (const o of conns) if (o.authed && !o.agent && o.tailnet?.nodeId) here.add(o.tailnet.nodeId);
    const oasis = new Set(peers.map((p) => p.dns));
    const accounts = opts.githubAccounts?.();
    const extras = {
      ...(accounts ? { githubAccounts: accounts } : {}),
      ...(identity
      ? {
          owner: identity.owner,
          devices: identity.nodes.map(({ dns, ...n }) => ({ ...n, oasis: n.self || oasis.has(dns), connected: here.has(n.id) })),
        }
      : {}),
    };
    const snap = buildSnapshot(store, machine, opts.workerClis, peers, opts.githubLogin?.(), opts.tools, opts.readiness, opts.keepAwake, opts.machineStatus, opts.threads, extras);
    return opts.terminal ? { ...snap, terminal: opts.terminal.status(c.term.peer) } : snap;
  };

  /** A fresh snapshot to every signed-in client, after the owner, devices or paired list changed. */
  function pushSnapshot() {
    if (closed) return;
    for (const c of conns) if (c.authed && !c.agent) send(c, snapshot(c));
  }

  function onHello(c: Conn, f: HelloFrame) {
    if (f.token === undefined) {
      if (!c.tailnet) return fail(c, "unpaired", undefined, true);
    } else {
      const hash = hashToken(f.token);
      if (!store.isTokenValid(hash)) return fail(c, "unpaired", undefined, true);
      c.tokenHash = hash;
      c.agent = (store.tokenDevice(hash) ?? "").startsWith("agent:");
    }
    c.authed = true;
    if (!c.agent) {
      send(c, snapshot(c));
      // The other clients see this node as connected now.
      if (c.tailnet?.nodeId) pushSnapshot();
    }
  }

  function onPair(c: Conn, code: string, device: string) {
    // `agent:` names run tokens, which may send only `agent.*`: a paired device never gets one.
    if (device.startsWith("agent:")) return fail(c, "forbidden", "a device name may not start with agent:", true);
    if (!consumePairCode(store, code, clock)) {
      c.badCodes++;
      return fail(c, "bad_code", undefined, c.badCodes >= maxBadPer);
    }
    const token = issueToken(store, device);
    const { id, model, version } = opts.machine;
    send(c, { type: "paired", token, machine: { id, model, version } });
  }

  async function runCommand(f: TypedCommandFrame, source?: string, device?: string): Promise<AckFrame> {
    const handler = handlers.get(f.cmd);
    if (!handler) return { type: "ack", id: f.id, ok: false, error: `unknown command: ${f.cmd}` };
    try {
      const prepared = handler.prepare ? await handler.prepare(f.args as never, ctx(source, device)) : undefined;
      const { result } = store.runCommand(f.id, (tx) => handler.apply(tx, f.args as never, prepared as never, ctx(source, device)));
      const plain = result !== null && typeof result === "object" && !Array.isArray(result);
      return { type: "ack", id: f.id, ok: true, ...(plain ? { result: result as Record<string, unknown> } : {}) };
    } catch (e) {
      return { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e), ...(e instanceof CommandRefused ? { result: e.result } : {}) };
    }
  }

  function dispatch(f: TypedCommandFrame, source?: string, device?: string): Promise<AckFrame> {
    if (store.getCommandResult(f.id).found) return Promise.resolve({ type: "ack", id: f.id, ok: true });
    const running = inflight.get(f.id);
    if (running) return running;
    const p = runCommand(f, source, device).finally(() => inflight.delete(f.id));
    inflight.set(f.id, p);
    return p;
  }

  async function onRead(c: Conn, f: TypedCommandFrame) {
    const cmd = f.cmd as ReadCommandName;
    if (!opts.reader) return send(c, { type: "ack", id: f.id, ok: false, error: `no reader for ${cmd}` });
    try {
      const value = await opts.reader.read(cmd, f.args);
      const id = readId(cmd, f.args);
      send(c, { type: "ack", id: f.id, ok: true });
      send(c, { type: "state", entity: READ_ENTITY[cmd], id, value } satisfies StateFrame);
    } catch (e) {
      send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function onRevoke(c: Conn, f: TypedCommandFrame) {
    if (!c.tokenHash) return send(c, { type: "ack", id: f.id, ok: false, error: "remove the device from your tailnet" });
    try {
      const hash = revokeDevice(store, c.tokenHash);
      send(c, { type: "ack", id: f.id, ok: true });
      for (const o of [...conns]) if (o.tokenHash === hash) o.ws.close(4401, "unpaired");
      pushSnapshot();
    } catch (e) {
      send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function onText(c: Conn, text: string) {
    const parsed = parseClientFrame(text);
    if (!parsed.ok) {
      let raw: { type?: unknown; id?: unknown } = {};
      try { raw = JSON.parse(text) as typeof raw; } catch { /* not JSON */ }
      if (c.authed && raw.type === "command" && typeof raw.id === "string" && raw.id !== "") {
        return send(c, { type: "ack", id: raw.id, ok: false, error: parsed.error });
      }
      return fail(c, "bad_frame", parsed.error, !c.authed);
    }
    const f: ClientFrame = parsed.value;
    if (f.type === "pair") return onPair(c, f.code, f.device);
    if (f.type === "hello") return onHello(c, f);
    if (!c.authed || (c.tokenHash && !store.isTokenValid(c.tokenHash))) return fail(c, "unpaired", undefined, true);
    if (c.agent && (f.type !== "command" || !f.cmd.startsWith("agent."))) return fail(c, "forbidden", "an agent token may send only agent.* commands", true);
    if (!c.agent && f.type === "command" && f.cmd.startsWith("agent.")) return send(c, { type: "ack", id: f.id, ok: false, error: "agent commands need an agent token" });
    if (f.type !== "command") return opts.terminal?.handle(c.term, f);
    if ((READ_COMMANDS as readonly string[]).includes(f.cmd)) return void onRead(c, f);
    if (f.cmd === "device.revoke") return onRevoke(c, f);
    void dispatch(f, sourceOf(c), c.tokenHash ?? c.tailnet?.node).then((ack) => send(c, ack));
  }

  function onConnection(ws: WebSocket, tailnet: TailnetWho | null = null) {
    const c: Conn = { ws, tokenHash: null, authed: false, agent: false, tailnet, badCodes: 0, alive: true, term: undefined as never };
    c.term = {
      // Only the Tailscale identity counts. A connection that logged in with a token has none, even on the tailnet.
      get peer() {
        return c.tailnet?.nodeId && !c.tokenHash ? { id: c.tailnet.nodeId, name: c.tailnet.node } : null;
      },
      send: (f) => send(c, f),
      buffered: () => ws.bufferedAmount,
      isOpen: () => ws.readyState === WebSocket.OPEN,
    };
    conns.add(c);
    ws.on("pong", () => (c.alive = true));
    ws.on("message", (data: RawData) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      onText(c, buf.toString("utf8"));
    });
    ws.on("close", () => {
      conns.delete(c);
      opts.terminal?.gone(c.term);
      if (c.authed && !c.agent && c.tailnet?.nodeId) pushSnapshot();
    });
    ws.on("error", () => ws.terminate());
  }

  const owners = new WeakMap<IncomingMessage, TailnetWho>();
  const tailnet = opts.tailnet;

  function verifyTailnet(info: { origin: string; req: IncomingMessage }, cb: (ok: boolean, code?: number, msg?: string) => void) {
    if (info.origin) return cb(false, 403, "Forbidden");
    const ip = (info.req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    void (async () => {
      try {
        const who = await tailnet!.whois(ip);
        const owner = self?.ownerLogin || (await tailnet!.selfInfo())?.ownerLogin;
        if (!who || !owner || who.login !== owner) return cb(false, 403, "Forbidden");
        owners.set(info.req, who);
        cb(true);
      } catch {
        cb(false, 403, "Forbidden");
      }
    })();
  }

  function bindTailnet(host: string): Promise<boolean> {
    return new Promise((resolve) => {
      const s = new WebSocketServer({ host, port: opts.tailnetPort ?? loopPort, maxPayload: 16 * 1024 * 1024, verifyClient: verifyTailnet });
      s.on("connection", (ws: WebSocket, req: IncomingMessage) => onConnection(ws, owners.get(req) ?? null));
      s.once("error", () => resolve(false));
      s.once("listening", () => {
        if (closed) {
          s.close();
          return resolve(false);
        }
        s.removeAllListeners("error");
        s.on("error", () => undefined);
        tailWss = { s, host };
        resolve(true);
      });
    });
  }

  function unbindTailnet() {
    const t = tailWss;
    tailWss = null;
    if (!t) return;
    for (const c of [...conns]) if (c.tailnet) c.ws.terminate();
    t.s.close();
  }

  async function syncTailnet() {
    if (!tailnet || tailBusy || closed) return;
    tailBusy = true;
    try {
      self = await tailnet.selfInfo().catch(() => null);
      const ip = self?.running ? self.ipv4 : null;
      if (opts.tailnetListen !== false) {
        if (tailWss && tailWss.host !== ip) unbindTailnet();
        if (ip && !tailWss) await bindTailnet(ip);
      }
      const before = JSON.stringify([peers, identity]);
      peers = self?.running ? await tailnet.peers().catch(() => []) : [];
      identity = self?.running ? await tailnet.identity().catch(() => null) : null;
      if (JSON.stringify([peers, identity]) !== before) pushSnapshot();
    } finally {
      tailBusy = false;
    }
  }

  return {
    get tailnetAddress() {
      const a = tailWss?.s.address() as AddressInfo | null | undefined;
      return a ? { host: tailWss!.host, port: a.port } : null;
    },
    listen() {
      return new Promise((resolve, reject) => {
        const s = new WebSocketServer({
          host: "127.0.0.1",
          port: opts.port ?? 7878,
          maxPayload: 16 * 1024 * 1024,
          verifyClient: (info: { origin: string }) => !info.origin,
        });
        wss = s;
        s.on("connection", (ws: WebSocket) => onConnection(ws));
        s.once("error", reject);
        s.once("listening", () => {
          loopPort = (s.address() as AddressInfo).port;
          unsubs = [
            bus.on("state", (st) => {
              for (const c of conns) if (c.authed && !c.agent) send(c, { type: "state", ...st });
            }),
          ];
          if (opts.terminal) {
            const t = opts.terminal;
            t.onStatus = () => {
              for (const c of conns) if (c.authed && !c.agent) send(c, { type: "state", entity: "terminal", id: "global", value: t.status(c.term.peer) });
            };
            // A phone that left without a close frame must not keep its terminal attached.
            pingTimer = setInterval(() => {
              for (const c of [...conns]) {
                if (!t.holds(c.term)) {
                  c.alive = true;
                  continue;
                }
                if (!c.alive) {
                  c.ws.terminate();
                  continue;
                }
                c.alive = false;
                c.ws.ping();
              }
            }, opts.terminalPingMs ?? 30_000);
            pingTimer.unref();
          }
          const done = () => resolve({ host: "127.0.0.1", port: loopPort });
          if (!tailnet) return done();
          tailTimer = setInterval(() => void syncTailnet(), opts.tailnetRetryMs ?? 30_000);
          tailTimer.unref();
          void Promise.race([syncTailnet(), new Promise((r) => setTimeout(r, 3000))]).finally(done);
        });
      });
    },
    close() {
      closed = true;
      if (tailTimer) clearInterval(tailTimer);
      tailTimer = null;
      if (pingTimer) clearInterval(pingTimer);
      pingTimer = null;
      const tw = tailWss;
      tailWss = null;
      for (const u of unsubs) u();
      unsubs = [];
      for (const c of conns) c.ws.terminate();
      tw?.s.close();
      return new Promise((resolve) => (wss ? wss.close(() => resolve()) : resolve()));
    },
    register(h) {
      handlers.set(h.cmd, h);
    },
    dropToken(hash) {
      for (const c of conns) if (c.tokenHash === hash) c.ws.close(4401, "unpaired");
    },
    get connectionCount() {
      return conns.size;
    },
    get appConnected() {
      for (const c of conns) if (c.authed && c.ws.readyState === WebSocket.OPEN && sourceOf(c) === "ios") return true;
      return false;
    },
  };
}
