// WebSocket server (stream B). Binds 127.0.0.1 only; `tailscale serve` publishes it to the tailnet.
// Protocol: docs/protocol.md. Built on the `ws` package (Node 25 has no stable built-in WebSocket server).
//
// Attachment upload wire format (not fixed by docs/protocol.md; chosen here):
//   1. text frame  {type:"command", id, cmd:"attachment.upload", args:{id,name,type}}
//   2. binary frames: the file bytes, in any chunk size
//   3. the upload ends at an empty binary frame, or at the next text frame from the app
//   The `ack` is sent when the upload ends. A repeated command id gets the first ack and its bytes are dropped.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import type { RawData } from "ws";
import type {
  AckFrame, ClientFrame, CommandName, HelloFrame, ServerFrame, StateFrame, TypedCommandFrame, UsageSummary,
} from "../contract/index.ts";
import { parseClientFrame } from "../contract/index.ts";
import { systemClock } from "../core/clock.ts";
import type { Bus, Clock, CommandContext, CommandHandler } from "../core/interfaces.ts";
import type { Store } from "../store/index.ts";
import { clearPairCodes, consumePairCode, hashToken, issueToken } from "./pairing.ts";
import { buildSnapshot } from "./snapshot.ts";
import type { MachineInfo } from "./snapshot.ts";

export const READ_COMMANDS = ["pr.diff", "task.transcript", "evidence.get"] as const;
export type ReadCommandName = (typeof READ_COMMANDS)[number];

/** Answers read commands. The returned value becomes the `state` frame's `value`. */
export interface ReadCommandReader {
  read(cmd: ReadCommandName, args: unknown): Promise<unknown>;
}

const READ_ENTITY = { "pr.diff": "pr_diff", "task.transcript": "transcript", "evidence.get": "evidence" } as const;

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
  /** Total bytes allowed per attachment. Default 100 MB. */
  maxAttachmentBytes?: number;
  usage?: () => UsageSummary;
  /** Bad pairing attempts before a connection is closed. Default 3. */
  maxBadCodesPerConnection?: number;
  /** Bad pairing attempts across all connections before every code is voided. Default 5. */
  maxBadCodesTotal?: number;
}

export interface OasisServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
  register(handler: CommandHandler<CommandName, never>): void;
  /** Close live connections that use this token hash. */
  dropToken(hash: string): void;
  readonly connectionCount: number;
}

interface Upload {
  id: string;
  name: string;
  type: string;
  cmdId: string;
  skip: boolean;
  chunks: Buffer[];
  bytes: number;
  tooBig: boolean;
}

interface Conn {
  ws: WebSocket;
  tokenHash: string | null;
  badCodes: number;
  upload: Upload | null;
}

const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

export function createServer(opts: ServerOptions): OasisServer {
  const { store, bus } = opts;
  const clock = opts.clock ?? systemClock;
  const attachmentsDir = opts.attachmentsDir ?? join(store.dataDir, "attachments");
  const maxAttachment = opts.maxAttachmentBytes ?? 100 * 1024 * 1024;
  const maxBadPer = opts.maxBadCodesPerConnection ?? 3;
  const maxBadTotal = opts.maxBadCodesTotal ?? 5;
  const handlers = new Map<string, CommandHandler<CommandName, never>>();
  for (const h of opts.handlers ?? []) handlers.set(h.cmd, h);
  const inflight = new Map<string, Promise<AckFrame>>();
  const conns = new Set<Conn>();
  let badCodesTotal = 0;
  let wss: WebSocketServer | null = null;
  let unsubs: (() => void)[] = [];

  const send = (c: Conn, f: ServerFrame) => {
    if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(f));
  };
  const fail = (c: Conn, code: string, message?: string, close = false) => {
    send(c, { type: "error", code, ...(message ? { message } : {}) });
    if (close) c.ws.close(code === "unpaired" ? 4401 : 1008, code);
  };
  const ctx = (): Omit<CommandContext, "tx"> => ({ store, clock, bus });

  // ---- hello: snapshot, replay, then live (all synchronous, so no event slips between) ----
  function onHello(c: Conn, f: HelloFrame) {
    const hash = hashToken(f.token);
    if (!store.isTokenValid(hash)) return fail(c, "unpaired", undefined, true);
    c.tokenHash = hash;
    send(c, buildSnapshot(store, opts.machine, opts.usage));
    const sessions = new Set([...store.listSessions(), ...Object.keys(f.cursors)]);
    for (const session of sessions) {
      for (const event of store.readEvents(session as never, f.cursors[session] ?? 0)) send(c, { type: "event", event });
    }
  }

  function onPair(c: Conn, code: string, device: string) {
    if (!consumePairCode(store, code, clock)) {
      c.badCodes++;
      badCodesTotal++;
      if (badCodesTotal >= maxBadTotal) {
        clearPairCodes(store);
        badCodesTotal = 0;
      }
      return fail(c, "bad_code", undefined, c.badCodes >= maxBadPer);
    }
    badCodesTotal = 0;
    const token = issueToken(store, device);
    const { id, model, version } = opts.machine;
    send(c, { type: "paired", token, machine: { id, model, version } });
  }

  // ---- commands ----
  async function runCommand(f: TypedCommandFrame): Promise<AckFrame> {
    const handler = handlers.get(f.cmd);
    if (!handler) return { type: "ack", id: f.id, ok: false, error: `unknown command: ${f.cmd}` };
    try {
      const prepared = handler.prepare ? await handler.prepare(f.args as never, ctx()) : undefined;
      store.runCommand(f.id, (tx) => handler.apply(tx, f.args as never, prepared as never, ctx()));
      return { type: "ack", id: f.id, ok: true };
    } catch (e) {
      return { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  function dispatch(f: TypedCommandFrame): Promise<AckFrame> {
    // A repeat id returns the first result and skips prepare and apply.
    if (store.getCommandResult(f.id).found) return Promise.resolve({ type: "ack", id: f.id, ok: true });
    const running = inflight.get(f.id);
    if (running) return running;
    const p = runCommand(f).finally(() => inflight.delete(f.id));
    inflight.set(f.id, p);
    return p;
  }

  async function onRead(c: Conn, f: TypedCommandFrame) {
    const cmd = f.cmd as ReadCommandName;
    if (!opts.reader) return send(c, { type: "ack", id: f.id, ok: false, error: `no reader for ${cmd}` });
    try {
      const value = await opts.reader.read(cmd, f.args);
      const a = f.args as { pr?: number; task?: number };
      const id = String(cmd === "task.transcript" ? a.task : a.pr);
      send(c, { type: "ack", id: f.id, ok: true });
      send(c, { type: "state", entity: READ_ENTITY[cmd], id, value } satisfies StateFrame);
    } catch (e) {
      send(c, { type: "ack", id: f.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  // ---- attachments ----
  function beginUpload(c: Conn, f: Extract<TypedCommandFrame, { cmd: "attachment.upload" }>) {
    const { id, name, type } = f.args;
    if (!SAFE_ID.test(id) || id === "." || id === "..") {
      return send(c, { type: "ack", id: f.id, ok: false, error: "invalid attachment id" });
    }
    c.upload = { id, name, type, cmdId: f.id, skip: store.getCommandResult(f.id).found, chunks: [], bytes: 0, tooBig: false };
    if (c.upload.skip) send(c, { type: "ack", id: f.id, ok: true });
  }

  function endUpload(c: Conn) {
    const u = c.upload;
    c.upload = null;
    if (!u || u.skip) return;
    if (u.tooBig) return send(c, { type: "ack", id: u.cmdId, ok: false, error: "attachment too large" });
    try {
      mkdirSync(attachmentsDir, { recursive: true });
      writeFileSync(join(attachmentsDir, u.id), Buffer.concat(u.chunks));
      writeFileSync(join(attachmentsDir, `${u.id}.json`), JSON.stringify({ id: u.id, name: u.name, type: u.type, bytes: u.bytes }));
      store.runCommand(u.cmdId, () => ({ attachment: u.id, bytes: u.bytes }));
      send(c, { type: "ack", id: u.cmdId, ok: true });
    } catch (e) {
      send(c, { type: "ack", id: u.cmdId, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function onBinary(c: Conn, data: Buffer) {
    const u = c.upload;
    if (!c.tokenHash || !u) return;
    if (data.length === 0) return endUpload(c);
    if (u.skip || u.tooBig) return;
    u.bytes += data.length;
    if (u.bytes > maxAttachment) {
      u.tooBig = true;
      u.chunks = [];
    } else u.chunks.push(data);
  }

  // ---- frame loop ----
  function onText(c: Conn, text: string) {
    if (c.upload) endUpload(c);
    const parsed = parseClientFrame(text);
    if (!parsed.ok) {
      // A command with a bad shape still gets an ack, so the app can stop retrying it.
      let raw: { type?: unknown; id?: unknown } = {};
      try { raw = JSON.parse(text) as typeof raw; } catch { /* not JSON */ }
      if (c.tokenHash && raw.type === "command" && typeof raw.id === "string" && raw.id !== "") {
        return send(c, { type: "ack", id: raw.id, ok: false, error: parsed.error });
      }
      return fail(c, "bad_frame", parsed.error, !c.tokenHash);
    }
    const f: ClientFrame = parsed.value;
    if (f.type === "pair") return onPair(c, f.code, f.device);
    if (f.type === "hello") return onHello(c, f);
    if (!c.tokenHash || !store.isTokenValid(c.tokenHash)) return fail(c, "unpaired", undefined, true);
    if ((READ_COMMANDS as readonly string[]).includes(f.cmd)) return void onRead(c, f);
    if (f.cmd === "attachment.upload") return beginUpload(c, f as Extract<TypedCommandFrame, { cmd: "attachment.upload" }>);
    void dispatch(f).then((ack) => send(c, ack));
  }

  function onConnection(ws: WebSocket) {
    const c: Conn = { ws, tokenHash: null, badCodes: 0, upload: null };
    conns.add(c);
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
      if (isBinary) onBinary(c, buf);
      else onText(c, buf.toString("utf8"));
    });
    ws.on("close", () => conns.delete(c));
    ws.on("error", () => ws.terminate());
  }

  return {
    listen() {
      return new Promise((resolve, reject) => {
        const s = new WebSocketServer({ host: "127.0.0.1", port: opts.port ?? 7878, maxPayload: 16 * 1024 * 1024 });
        wss = s;
        s.on("connection", onConnection);
        s.once("error", reject);
        s.once("listening", () => {
          unsubs = [
            bus.on("event", (event) => {
              for (const c of conns) if (c.tokenHash) send(c, { type: "event", event });
            }),
            bus.on("state", (st) => {
              for (const c of conns) if (c.tokenHash) send(c, { type: "state", ...st });
            }),
          ];
          resolve({ host: "127.0.0.1", port: (s.address() as AddressInfo).port });
        });
      });
    },
    close() {
      for (const u of unsubs) u();
      unsubs = [];
      for (const c of conns) c.ws.terminate();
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
  };
}
