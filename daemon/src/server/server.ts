// WebSocket server (stream B). Binds 127.0.0.1 (token login) and the Mac's Tailscale IPv4 (the tailnet is the login).
// Tailnet connections: WireGuard authenticates the remote IP, `tailscale whois` names its user, and only the
// owner of this Mac's Tailscale user is let in. Loopback still needs a token. Never binds any other interface.
// Protocol: docs/protocol.md. Built on the `ws` package (Node 25 has no stable built-in WebSocket server).
//
// Attachment upload wire format (not fixed by docs/protocol.md; chosen here):
//   1. text frame  {type:"command", id, cmd:"attachment.upload", args:{id,name,type}}
//   2. binary frames: the file bytes, in any chunk size
//   3. the upload ends at an empty binary frame, or at the next text frame from the app
//   The `ack` is sent when the upload ends. A repeated command id gets the first ack and its bytes are dropped.
//   Chunks stream to a temp file in the attachments dir; the end marker renames it into place.
//   An attachment id that already exists is refused.

import { closeSync, existsSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import type { RawData } from "ws";
import type {
  AckFrame, ClientFrame, CommandArgs, CommandName, EnvState, HelloFrame, KeepAwakeState, ReadinessCheck, LeadCatalogProvider, ServerFrame, ToolStatus, WeekStats, WorkerCapabilities, WorkerCliStatus, WorkerProvider, StateFrame, TypedCommandFrame, UsageSummary,
} from "../contract/index.ts";
import { parseClientFrame } from "../contract/index.ts";
import { MAX_ATTACHMENT_BYTES } from "../agent/attachments.ts";
import { systemClock } from "../core/clock.ts";
import { CommandRefused } from "../core/refusal.ts";
import type { TaskScope } from "../env/tokens.ts";
import type { Bus, Clock, CommandContext, CommandHandler } from "../core/interfaces.ts";
import type { Store } from "../store/index.ts";
import { consumePairCode, hashToken, issueToken, revokeDevice } from "./pairing.ts";
import { buildSnapshot } from "./snapshot.ts";
import type { MachineInfo } from "./snapshot.ts";
import type { Tailnet, TailnetPeer, TailnetSelf, TailnetWho } from "./tailnet.ts";

export const READ_COMMANDS = ["pr.diff", "repo.overview", "repo.prs", "pr.view", "task.transcript", "evidence.get", "task.run_diff", "fs.list", "fs.read", "repo.graph", "repo.commit"] as const;
export type ReadCommandName = (typeof READ_COMMANDS)[number];

/** Answers read commands. The returned value becomes the `state` frame's `value`. */
export interface ReadCommandReader {
  read(cmd: ReadCommandName, args: unknown): Promise<unknown>;
}

const READ_ENTITY = {
  "pr.diff": "pr_diff", "repo.overview": "repo_overview", "repo.prs": "repo_prs", "pr.view": "gh_pr", "task.transcript": "transcript", "evidence.get": "evidence", "task.run_diff": "run_diff",
  "fs.list": "fs_dir", "fs.read": "fs_file", "repo.graph": "repo_graph", "repo.commit": "repo_commit",
} as const;

/** The `id` of a read's state frame: the entity's key, which the app files the reply under. */
function readId(cmd: ReadCommandName, args: unknown): string {
  const a = args as { pr?: number; task?: number; run?: number; workspace?: string; repo?: string; state?: string; cursor?: string; number?: number; path?: string; offset?: number; sha?: string };
  switch (cmd) {
    case "task.run_diff": return `${a.task}:${a.run}`;
    case "task.transcript": return String(a.task);
    case "repo.overview": return `${a.workspace}|${a.repo}`;
    case "repo.prs": return `${a.workspace}|${a.repo}|${a.state}|${a.cursor ?? "0"}`;
    case "pr.view": return `${a.workspace}|${a.repo}|${a.number}`;
    case "fs.list": return `${a.workspace}|${a.path}`;
    case "fs.read": return `${a.workspace}|${a.path}|${a.offset ?? 0}`;
    case "repo.graph": return `${a.workspace}|${a.repo}|${a.cursor ?? "0"}`;
    case "repo.commit": return `${a.workspace}|${a.repo}|${a.sha}`;
    default: return String(a.pr);
  }
}

/** One live dictation: PCM in, frames out through the `send` given at start. */
export interface DictationHandle {
  push(pcm: Uint8Array): void;
  stop(): Promise<unknown>;
}

/** Creates a dictation for a connection. Frames (`draft`, `final`, `error`) go to that connection only. */
export interface DictationHost {
  start(id: string, send: (frame: ServerFrame) => void): DictationHandle | Promise<DictationHandle>;
}

export interface ServerOptions {
  store: Store;
  bus: Bus;
  machine: MachineInfo;
  /** Default 7878. Use 0 for an ephemeral port. */
  port?: number;
  clock?: Clock;
  handlers?: readonly CommandHandler<CommandName, never>[];
  reader?: ReadCommandReader;
  /** Default `<store.dataDir>/attachments`. */
  attachmentsDir?: string;
  /** Total bytes allowed per attachment. Default 20 MB. */
  maxAttachmentBytes?: number;
  usage?: () => UsageSummary;
  /** The lead's provider and model choices, for the snapshot. */
  leadCatalog?: () => LeadCatalogProvider[];
  /** Worker CLI statuses, for the snapshot. */
  workerClis?: () => WorkerCliStatus[];
  /** `worker_capabilities`: what each worker runtime can do now. */
  workerCaps?: () => Record<WorkerProvider, WorkerCapabilities>;
  /** Dev tool statuses, for the snapshot. */
  tools?: () => ToolStatus[];
  /** The last 7 days, for the snapshot. */
  stats?: () => WeekStats;
  /** Readiness checks, for the snapshot. */
  readiness?: () => ReadinessCheck[];
  /** Keep-awake state, for the snapshot. */
  keepAwake?: () => KeepAwakeState | undefined;
  /** The GitHub login of `gh`, for the snapshot. */
  githubLogin?: () => string | undefined;
  /** Environment state by workspace id, for the snapshot. */
  env?: () => Record<string, EnvState>;
  /** Resolves a per-task token (`OASIS_TASK_TOKEN`) to its scope. A task connection may only run `env.run`. */
  taskAuth?: (token: string) => TaskScope | undefined;
  /** Runs `env.run`: output goes through `emit`, the result is the ack's `result`. `scope` is null for a user on a device token. */
  runHost?: (scope: TaskScope | null, args: CommandArgs<"env.run">, emit: (chunk: string) => void, signal: AbortSignal) => Promise<Record<string, unknown>>;
  /** Handles `dictation.start` / `dictation.stop` and the binary frames between them. */
  dictation?: DictationHost;
  /** Tailscale identity. Without it there is no tailnet listener and the snapshot has no peers. */
  tailnet?: Tailnet;
  /** Port of the tailnet listener. Default: the loopback port. Tests set 0. */
  tailnetPort?: number;
  /** How often a missing or changed tailnet address is checked. Default 30 s. */
  tailnetRetryMs?: number;
  /** Bad pairing attempts before a connection is closed. Default 3. */
  maxBadCodesPerConnection?: number;
}

export interface OasisServer {
  listen(): Promise<{ host: string; port: number }>;
  /** Where the tailnet listener is bound now, or null while Tailscale is off. */
  readonly tailnetAddress: { host: string; port: number } | null;
  close(): Promise<void>;
  register(handler: CommandHandler<CommandName, never>): void;
  /** Close live connections that use this token hash. */
  dropToken(hash: string): void;
  readonly connectionCount: number;
  /** True while a paired phone app has an open socket (the terminal UI does not count). */
  readonly appConnected: boolean;
}

interface Upload {
  id: string;
  name: string;
  type: string;
  cmdId: string;
  skip: boolean;
  /** Temp file path and open fd; null when skipped, refused or aborted. */
  tmp: string | null;
  fd: number | null;
  bytes: number;
  tooBig: boolean;
}

interface Conn {
  ws: WebSocket;
  /** Set when the connection logged in with a token. */
  tokenHash: string | null;
  /** Logged in, by token or by tailnet identity. */
  authed: boolean;
  /** Set on a connection that came in on the tailnet listener. */
  tailnet: TailnetWho | null;
  badCodes: number;
  /** Set when the connection logged in with a task token: it can run profiles and nothing else. */
  task: { token: string; scope: TaskScope } | null;
  /** The running `env.run` of this connection; closing the socket aborts it. */
  runs: Set<AbortController>;
  upload: Upload | null;
  dictation: { id: string; handle: DictationHandle } | null;
}

const limitText = (n: number): string => (n >= 1024 * 1024 ? `${Math.round(n / 1024 / 1024)} MB` : `${n} bytes`);
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function createServer(opts: ServerOptions): OasisServer {
  const { store, bus } = opts;
  const clock = opts.clock ?? systemClock;
  const attachmentsDir = opts.attachmentsDir ?? join(store.dataDir, "attachments");
  const maxAttachment = opts.maxAttachmentBytes ?? MAX_ATTACHMENT_BYTES;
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
  let loopPort = 0;
  let unsubs: (() => void)[] = [];

  const send = (c: Conn, f: ServerFrame) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(f));
  };
  const fail = (c: Conn, code: string, message?: string, close = false) => {
    send(c, { type: "error", code, ...(message ? { message } : {}) });
    if (close) c.ws.close(code === "unpaired" ? 4401 : 1008, code);
  };
  const ctx = (source?: string, device?: string): Omit<CommandContext, "tx"> => ({ store, clock, bus, ...(source ? { source } : {}), ...(device ? { device } : {}) });
  /** The terminal UI pairs as device "terminal" (see tui/localPair.ts); every other device is the phone. */
  const sourceOf = (c: Conn): string => (c.tokenHash && store.tokenDevice(c.tokenHash) === "terminal" ? "tui" : "ios");
  const snapshot = () => {
    // The tailnet HostName ("MacBook Pro") reads better than the local hostname; the id never changes.
    const base = { ...opts.machine, started_at: startedAt };
    const tailnetDomain = self?.running ? self.dnsName.replace(/\.$/, "").split(".").slice(1).join(".") : "";
    const machine = self?.shortName
      ? { ...base, host: self.shortName, ...(self.hostName ? { name: self.hostName } : {}), ...(tailnetDomain ? { tailnet: tailnetDomain } : {}) }
      : base;
    return buildSnapshot(store, machine, opts.usage, opts.leadCatalog, opts.workerClis, peers, opts.githubLogin?.(), opts.tools, opts.stats, opts.workerCaps, opts.readiness, opts.keepAwake, opts.env);
  };

  // ---- hello: snapshot, replay, then live (all synchronous, so no event slips between) ----
  function onHello(c: Conn, f: HelloFrame) {
    if (f.token === undefined) {
      // No token: only a tailnet connection (already checked against the owner) may log in. Loopback needs a token.
      if (!c.tailnet) return fail(c, "unpaired", undefined, true);
    } else {
      const hash = hashToken(f.token);
      if (!store.isTokenValid(hash)) {
        // Not a device token: a task token logs in without a snapshot, replay or broadcasts.
        const scope = opts.taskAuth?.(f.token);
        if (!scope) return fail(c, "unpaired", undefined, true);
        c.task = { token: f.token, scope };
        c.authed = true;
        return;
      }
      c.tokenHash = hash;
    }
    c.authed = true;
    send(c, snapshot());
    const sessions = new Set([...store.listSessions(), ...Object.keys(f.cursors)]);
    for (const session of sessions) {
      for (const event of store.readEvents(session as never, f.cursors[session] ?? 0)) send(c, { type: "event", event });
    }
  }

  function onPair(c: Conn, code: string, device: string) {
    if (!consumePairCode(store, code, clock)) {
      c.badCodes++;
      return fail(c, "bad_code", undefined, c.badCodes >= maxBadPer);
    }
    const token = issueToken(store, device);
    const { id, model, version } = opts.machine;
    send(c, { type: "paired", token, machine: { id, model, version } });
  }

  // ---- commands ----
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

  /** `env.run`: stream `run` frames, then the ack. A task token runs in its own scope; a device token names a folder. */
  async function onRun(c: Conn, f: Extract<TypedCommandFrame, { cmd: "env.run" }>) {
    if (!opts.runHost) return send(c, { type: "ack", id: f.id, ok: false, error: "profiles are not available" });
    const ctl = new AbortController();
    c.runs.add(ctl);
    try {
      const result = await opts.runHost(c.task?.scope ?? null, f.args, (chunk) => send(c, { type: "run", id: f.id, chunk }), ctl.signal);
      send(c, { type: "ack", id: f.id, ok: true, result });
    } catch (e) {
      send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      c.runs.delete(ctl);
    }
  }

  function dispatch(f: TypedCommandFrame, source?: string, device?: string): Promise<AckFrame> {
    // A repeat id returns the first result and skips prepare and apply.
    // Repeats return ok:true only because failed commands are never recorded (store.runCommand rolls back on throw).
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

  // ---- attachments ----
  const abortUpload = (u: Upload) => {
    if (u.fd !== null) {
      try { closeSync(u.fd); } catch { /* already closed */ }
      u.fd = null;
    }
    if (u.tmp) rmSync(u.tmp, { force: true });
    u.tmp = null;
  };

  function beginUpload(c: Conn, f: Extract<TypedCommandFrame, { cmd: "attachment.upload" }>) {
    const { id, name, type } = f.args;
    if (!SAFE_ID.test(id) || id === "." || id === "..") {
      return send(c, { type: "ack", id: f.id, ok: false, error: "invalid attachment id" });
    }
    const u: Upload = { id, name, type, cmdId: f.id, skip: store.getCommandResult(f.id).found, tmp: null, fd: null, bytes: 0, tooBig: false };
    if (u.skip) {
      c.upload = u;
      return send(c, { type: "ack", id: f.id, ok: true });
    }
    if (existsSync(join(attachmentsDir, id))) {
      return send(c, { type: "ack", id: f.id, ok: false, error: "attachment id already exists" });
    }
    try {
      mkdirSync(attachmentsDir, { recursive: true });
      u.tmp = join(attachmentsDir, `.${id}.${randomBytes(6).toString("hex")}.part`);
      u.fd = openSync(u.tmp, "wx");
    } catch (e) {
      abortUpload(u);
      return send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
    c.upload = u;
  }

  function endUpload(c: Conn) {
    const u = c.upload;
    c.upload = null;
    if (!u || u.skip) return;
    if (u.tooBig) return send(c, { type: "ack", id: u.cmdId, ok: false, error: `attachment too large (max ${limitText(maxAttachment)})` });
    try {
      if (u.fd !== null) closeSync(u.fd);
      u.fd = null;
      const dest = join(attachmentsDir, u.id);
      if (existsSync(dest)) throw new Error("attachment id already exists");
      renameSync(u.tmp!, dest);
      u.tmp = null;
      writeFileSync(`${dest}.json`, JSON.stringify({ id: u.id, name: u.name, type: u.type, bytes: u.bytes }));
      store.runCommand(u.cmdId, () => ({ attachment: u.id, bytes: u.bytes }));
      send(c, { type: "ack", id: u.cmdId, ok: true });
    } catch (e) {
      abortUpload(u);
      send(c, { type: "ack", id: u.cmdId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function onBinary(c: Conn, data: Buffer) {
    const u = c.upload;
    if (!c.authed) return;
    if (!u) {
      if (c.dictation && data.length > 0 && data.length % 2 === 0) c.dictation.handle.push(data);
      return;
    }
    if (data.length === 0) return endUpload(c);
    if (u.skip || u.tooBig || u.fd === null) return;
    u.bytes += data.length;
    try {
      if (u.bytes > maxAttachment) {
        u.tooBig = true;
        abortUpload(u);
      } else writeSync(u.fd, data);
    } catch (e) {
      // Disk error: end the upload now with a failed ack.
      c.upload = null;
      abortUpload(u);
      send(c, { type: "ack", id: u.cmdId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async function onDictationStart(c: Conn, f: Extract<TypedCommandFrame, { cmd: "dictation.start" }>) {
    if (!opts.dictation) return send(c, { type: "ack", id: f.id, ok: false, error: "dictation is not available" });
    if (c.dictation) return send(c, { type: "ack", id: f.id, ok: false, error: "a dictation is already running" });
    try {
      const handle = await opts.dictation.start(f.args.id, (frame) => send(c, frame));
      c.dictation = { id: f.args.id, handle };
      send(c, { type: "ack", id: f.id, ok: true });
    } catch (e) {
      send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  async function onDictationStop(c: Conn, f: Extract<TypedCommandFrame, { cmd: "dictation.stop" }>) {
    const d = c.dictation;
    if (!d || d.id !== f.args.id) return send(c, { type: "ack", id: f.id, ok: false, error: "no such dictation" });
    c.dictation = null;
    // The `final` (or `error`) frame goes out before the ack.
    await d.handle.stop().catch(() => undefined);
    send(c, { type: "ack", id: f.id, ok: true });
  }

  function onRevoke(c: Conn, f: TypedCommandFrame) {
    if (!c.tokenHash) return send(c, { type: "ack", id: f.id, ok: false, error: "remove the device from your tailnet" });
    try {
      const hash = revokeDevice(store, c.tokenHash);
      send(c, { type: "ack", id: f.id, ok: true });
      for (const o of [...conns]) if (o.tokenHash === hash) o.ws.close(4401, "unpaired");
    } catch (e) {
      send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ---- frame loop ----
  function onText(c: Conn, text: string) {
    if (c.upload) endUpload(c);
    const parsed = parseClientFrame(text);
    if (!parsed.ok) {
      // A command with a bad shape still gets an ack, so the app can stop retrying it.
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
    if (!c.authed || (c.tokenHash && !store.isTokenValid(c.tokenHash)) || (c.task && !opts.taskAuth?.(c.task.token))) return fail(c, "unpaired", undefined, true);
    if (c.task && f.cmd !== "env.run") return send(c, { type: "ack", id: f.id, ok: false, error: `a task token cannot run ${f.cmd}` });
    if (f.cmd === "env.run") return void onRun(c, f as Extract<TypedCommandFrame, { cmd: "env.run" }>);
    if ((READ_COMMANDS as readonly string[]).includes(f.cmd)) return void onRead(c, f);
    if (f.cmd === "device.revoke") return onRevoke(c, f);
    if (f.cmd === "dictation.start") return void onDictationStart(c, f as Extract<TypedCommandFrame, { cmd: "dictation.start" }>);
    if (f.cmd === "dictation.stop") return void onDictationStop(c, f as Extract<TypedCommandFrame, { cmd: "dictation.stop" }>);
    if (f.cmd === "attachment.upload") return beginUpload(c, f as Extract<TypedCommandFrame, { cmd: "attachment.upload" }>);
    void dispatch(f, sourceOf(c), c.tokenHash ?? c.tailnet?.node).then((ack) => send(c, ack));
  }

  function onConnection(ws: WebSocket, tailnet: TailnetWho | null = null) {
    const c: Conn = { ws, tokenHash: null, authed: false, tailnet, badCodes: 0, task: null, runs: new Set(), upload: null, dictation: null };
    conns.add(c);
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      if (isBinary) onBinary(c, buf);
      else onText(c, buf.toString("utf8"));
    });
    ws.on("close", () => {
      conns.delete(c);
      for (const r of c.runs) r.abort();
      if (c.upload) abortUpload(c.upload);
      c.upload = null;
      c.dictation = null; // a dropped recording is discarded: nobody is left to get its `final` frame
    });
    ws.on("error", () => ws.terminate());
  }

  // ---- tailnet listener ----
  const owners = new WeakMap<IncomingMessage, TailnetWho>();
  const tailnet = opts.tailnet;

  /** Accept only the owner of this Mac's Tailscale user. Everything else gets 403. */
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
    // Connections that came in on the old address are gone with it.
    for (const c of [...conns]) if (c.tailnet) c.ws.terminate();
    t.s.close();
  }

  /** One pass: read the Tailscale state, (re)bind the listener to its IPv4, refresh peers. */
  async function syncTailnet() {
    if (!tailnet || tailBusy || closed) return;
    tailBusy = true;
    try {
      self = await tailnet.selfInfo().catch(() => null);
      const ip = self?.running ? self.ipv4 : null;
      if (tailWss && tailWss.host !== ip) unbindTailnet();
      if (ip && !tailWss) await bindTailnet(ip);
      peers = self?.running ? await tailnet.peers().catch(() => []) : [];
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
          // Browsers always send Origin; the iOS app's URLSession does not. Refuse pages on the Mac.
          verifyClient: (info: { origin: string }) => !info.origin,
        });
        wss = s;
        s.on("connection", (ws: WebSocket) => onConnection(ws));
        s.once("error", reject);
        s.once("listening", () => {
          loopPort = (s.address() as AddressInfo).port;
          unsubs = [
            bus.on("event", (event) => {
              for (const c of conns) if (c.authed && !c.task) send(c, { type: "event", event });
            }),
            bus.on("state", (st) => {
              for (const c of conns) if (c.authed && !c.task) send(c, { type: "state", ...st });
            }),
            bus.on("delta", (d) => {
              for (const c of conns) if (c.authed && !c.task) send(c, { type: "delta", session: d.session, turn: d.turn, text: d.text });
            }),
          ];
          const done = () => resolve({ host: "127.0.0.1", port: loopPort });
          if (!tailnet) return done();
          tailTimer = setInterval(() => void syncTailnet(), opts.tailnetRetryMs ?? 30_000);
          tailTimer.unref();
          // A hung `tailscale` must not hold the daemon's start.
          void Promise.race([syncTailnet(), new Promise((r) => setTimeout(r, 3000))]).finally(done);
        });
      });
    },
    close() {
      closed = true;
      if (tailTimer) clearInterval(tailTimer);
      tailTimer = null;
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
