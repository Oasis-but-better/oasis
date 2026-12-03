// Terminal sessions for approved iPhones. Rules (docs/protocol.md, "Terminal"): off by default, approved per
// Tailscale node on this Mac, bound to the node that opened it. Input and output are never logged or stored on disk.

import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import type {
  TerminalAttachFrame, TerminalClientFrame, TerminalDenyReason, TerminalEndReason, TerminalOpenFrame, TerminalServerFrame, TerminalStatus, Workspace,
} from "../contract/index.ts";
import { TERMINAL_LIMITS } from "../contract/index.ts";
import type { Clock } from "../core/interfaces.ts";
import { systemClock } from "../core/clock.ts";
import type { Store } from "../store/index.ts";
import type { Pty, PtySpawner } from "./pty.ts";

export const SCROLLBACK_BYTES = 256 * 1024;
const HIGH_WATER = 256 * 1024;
const LOW_WATER = 64 * 1024;
const DRAIN_MS = 25;
const POLL_MS = 500;
const KILL_GRACE_MS = 1000;
export const DETACH_LIMIT_MS = 30 * 60_000;

/** A caller's Tailscale identity. */
export interface TerminalPeer {
  id: string;
  name: string;
}

/** One socket. `peer` is null for a loopback or token connection, which can never open a terminal. */
export interface TerminalClient {
  readonly peer: TerminalPeer | null;
  send(f: TerminalServerFrame): void;
  /** Bytes queued on the socket and not yet sent. */
  buffered(): number;
  isOpen(): boolean;
}

export interface TerminalOptions {
  store: Store;
  spawn: PtySpawner;
  clock?: Clock;
  log?: (line: string) => void;
  /** A status or a session list changed: send each connection its own status. */
  onStatus?: () => void;
  maxSessions?: number;
  detachMs?: number;
  pollMs?: number;
}

const DENY_TEXT: Record<TerminalDenyReason, string> = {
  off: "The terminal is off on this Mac. Run: oasis terminal on",
  pending: "Waiting for approval on this Mac. Run: oasis terminal approve",
  revoked: "This device may not open a terminal on this Mac.",
  not_tailnet: "The terminal needs a Tailscale connection.",
  unknown_workspace: "This Mac does not have that workspace folder.",
  limit: "Too many terminals are open on this Mac.",
  not_found: "That terminal has ended.",
  unavailable: "The terminal does not work on this Mac. See the daemon log.",
};

/** The last `SCROLLBACK_BYTES` of output, in one fixed block. */
export class Scrollback {
  private readonly buf: Buffer;
  private total = 0;

  constructor(size = SCROLLBACK_BYTES) {
    this.buf = Buffer.alloc(size);
  }

  push(chunk: Buffer): void {
    const size = this.buf.length;
    const c = chunk.length > size ? chunk.subarray(chunk.length - size) : chunk;
    this.total += chunk.length - c.length;
    const at = this.total % size;
    const head = Math.min(c.length, size - at);
    c.copy(this.buf, at, 0, head);
    c.copy(this.buf, 0, head);
    this.total += c.length;
  }

  read(): Buffer {
    const size = this.buf.length;
    if (this.total <= size) return Buffer.from(this.buf.subarray(0, this.total));
    const at = this.total % size;
    const out = Buffer.concat([this.buf.subarray(at), this.buf.subarray(0, at)]);
    // The oldest byte may be inside an escape sequence or a character: start at the next line.
    const nl = out.indexOf(0x0a);
    return nl >= 0 ? out.subarray(nl + 1) : out;
  }
}

interface Session {
  id: string;
  peer: TerminalPeer;
  workspace: string;
  startedAt: Date;
  pty: Pty;
  scrollback: Scrollback;
  client: TerminalClient | null;
  seq: number;
  drain: ReturnType<typeof setInterval> | null;
  detachTimer: ReturnType<typeof setTimeout> | null;
}

export class TerminalManager {
  private readonly store: Store;
  private readonly clock: Clock;
  private readonly log: (line: string) => void;
  private readonly sessions = new Map<string, Session>();
  private readonly dying = new Set<Promise<void>>();
  private starting = 0;
  private closed = false;
  private poll: ReturnType<typeof setInterval> | null = null;
  private lastPolicy = "";
  onStatus: () => void;

  constructor(private readonly opts: TerminalOptions) {
    this.store = opts.store;
    this.clock = opts.clock ?? systemClock;
    this.log = opts.log ?? (() => undefined);
    this.onStatus = opts.onStatus ?? (() => undefined);
    this.lastPolicy = this.policyKey();
    this.poll = setInterval(() => this.enforce(), opts.pollMs ?? POLL_MS);
    this.poll.unref();
  }

  // ---- Policy: read from the store on every check, so a change on the Mac takes effect at once. ----

  /** Why this client may not use a terminal now, or null. Fails closed. */
  private refusal(c: { peer: TerminalPeer | null }): TerminalDenyReason | null {
    if (!c.peer) return "not_tailnet";
    try {
      if (!this.store.terminalEnabled()) return "off";
      const status = this.store.terminalNode(c.peer.id)?.status;
      return status === "approved" ? null : status === "revoked" ? "revoked" : "pending";
    } catch {
      return "unavailable";
    }
  }

  private policyKey(): string {
    try {
      return JSON.stringify([this.store.terminalEnabled(), this.store.listTerminalNodes().map((n) => [n.node, n.status])]);
    } catch {
      return "unreadable";
    }
  }

  /** Ends sessions whose node lost access, and tells the app when access changed. */
  private enforce(): void {
    const key = this.policyKey();
    if (key === this.lastPolicy) return;
    this.lastPolicy = key;
    for (const s of [...this.sessions.values()]) {
      const why = this.refusal(s);
      if (why) this.end(s, why === "off" ? "off" : "revoked");
    }
    this.onStatus();
  }

  status(peer: TerminalPeer | null): TerminalStatus {
    let enabled = false;
    let access: TerminalStatus["access"] = peer ? "none" : "unavailable";
    try {
      enabled = this.store.terminalEnabled();
      if (peer) access = this.store.terminalNode(peer.id)?.status ?? "none";
    } catch {
      // Unreadable counts as off.
    }
    const mine = peer ? [...this.sessions.values()].filter((s) => s.peer.id === peer.id) : [];
    return { enabled, access, sessions: mine.map((s) => ({ terminal: s.id, workspace: s.workspace, started_at: s.startedAt.toISOString() })) };
  }

  holds(c: TerminalClient): boolean {
    for (const s of this.sessions.values()) if (s.client === c) return true;
    return false;
  }

  // ---- Frames ----

  handle(c: TerminalClient, f: TerminalClientFrame): void {
    switch (f.type) {
      case "terminal.open":
        return void this.open(c, f).catch((e: unknown) => {
          this.note(`unavailable ${e instanceof Error ? e.message.split("\n")[0] : "error"}`);
          this.deny(c, f.id, "unavailable", f.workspace);
        });
      case "terminal.attach": return this.attach(c, f);
      default: break;
    }
    const s = this.sessions.get(f.terminal);
    if (!s || s.client !== c) return;
    const why = this.refusal(c);
    if (why) return this.end(s, why === "off" ? "off" : "revoked");
    switch (f.type) {
      case "terminal.input": return s.pty.write(Buffer.from(f.data, "base64"));
      case "terminal.resize": return this.resize(s, f.cols, f.rows);
      case "terminal.detach": return this.detach(s);
      case "terminal.close": return this.end(s, "closed");
    }
  }

  /** The socket closed. Its sessions keep running, without a reader, until the detach limit. */
  gone(c: TerminalClient): void {
    for (const s of [...this.sessions.values()]) if (s.client === c) this.detach(s);
  }

  private deny(c: TerminalClient, id: string, reason: TerminalDenyReason, workspace?: string): void {
    const ws = workspace === undefined ? "" : ` workspace=${JSON.stringify(workspace)}`;
    this.note(`deny ${this.who(c.peer)}${ws} reason=${reason}`);
    c.send({ type: "terminal.denied", id, reason, message: DENY_TEXT[reason] });
  }

  private async open(c: TerminalClient, f: TerminalOpenFrame): Promise<void> {
    const deny = (reason: TerminalDenyReason) => this.deny(c, f.id, reason, f.workspace);
    if (this.closed) return deny("unavailable");
    const why = this.refusal(c);
    if (why === "pending") this.request(c.peer!);
    if (why) return deny(why);
    const ws = this.store.get<Workspace>("workspaces", f.workspace);
    if (!ws || !isDir(ws.folder)) return deny("unknown_workspace");
    if (this.sessions.size + this.starting >= (this.opts.maxSessions ?? TERMINAL_LIMITS.sessions)) return deny("limit");

    let pty: Pty;
    this.starting++;
    try {
      pty = await this.opts.spawn({ cwd: ws.folder, cols: f.cols, rows: f.rows });
    } catch (e) {
      this.note(`unavailable ${(e as Error).message.split("\n")[0]}`);
      return deny("unavailable");
    } finally {
      this.starting--;
    }
    const s: Session = {
      id: randomBytes(32).toString("base64url"),
      peer: c.peer!,
      workspace: f.workspace,
      startedAt: this.clock.now(),
      pty,
      scrollback: new Scrollback(),
      client: null,
      seq: 0,
      drain: null,
      detachTimer: null,
    };
    this.sessions.set(s.id, s);
    this.note(`start ${this.who(s.peer)} workspace=${JSON.stringify(s.workspace)}`);
    pty.onData((d) => this.output(s, d));
    pty.onExit((code) => this.end(s, "exited", code));
    // Access can change, and the socket or the daemon can close, while the shell starts.
    const late = this.refusal(c);
    if (this.closed) return this.end(s, "shutdown");
    if (late) return this.end(s, late === "off" ? "off" : "revoked");
    if (c.isOpen()) {
      s.client = c;
      c.send({ type: "terminal.opened", id: f.id, terminal: s.id, workspace: s.workspace, reattached: false });
    } else this.detach(s);
    this.onStatus();
  }

  private attach(c: TerminalClient, f: TerminalAttachFrame): void {
    const why = this.refusal(c);
    if (why) return this.deny(c, f.id, why);
    const s = this.sessions.get(f.terminal);
    // Another node's session and a missing one answer the same way.
    if (!s || s.peer.id !== c.peer!.id) return this.deny(c, f.id, "not_found");
    this.detach(s);
    if (s.detachTimer) clearTimeout(s.detachTimer);
    s.detachTimer = null;
    s.client = c;
    s.seq = 0;
    c.send({
      type: "terminal.opened", id: f.id, terminal: s.id, workspace: s.workspace, reattached: true,
      replay: s.scrollback.read().toString("base64"),
    });
    this.resize(s, f.cols, f.rows);
    this.note(`attach ${this.who(s.peer)} workspace=${JSON.stringify(s.workspace)}`);
  }

  private request(peer: TerminalPeer): void {
    const known = this.store.terminalNode(peer.id);
    this.store.requestTerminal(peer.id, peer.name);
    if (!known) this.note(`request ${this.who(peer)}`);
  }

  // ---- Output ----

  private output(s: Session, d: Buffer): void {
    if (!this.sessions.has(s.id)) return;
    s.scrollback.push(d);
    const c = s.client;
    if (!c) return;
    c.send({ type: "terminal.output", terminal: s.id, seq: ++s.seq, data: d.toString("base64") });
    if (s.drain || c.buffered() < HIGH_WATER) return;
    // The phone is slower than the shell: stop reading, so the kernel blocks the writer.
    s.pty.pause();
    s.drain = setInterval(() => {
      if (c.buffered() > LOW_WATER) return;
      this.stopDrain(s);
      s.pty.resume();
    }, DRAIN_MS);
  }

  private stopDrain(s: Session): void {
    if (s.drain) clearInterval(s.drain);
    s.drain = null;
  }

  private resize(s: Session, cols: number, rows: number): void {
    try {
      s.pty.resize(cols, rows);
    } catch {
      // The shell is on its way out; its exit ends the session.
    }
  }

  // ---- Ends ----

  private detach(s: Session): void {
    if (s.drain) {
      this.stopDrain(s);
      s.pty.resume();
    }
    s.client = null;
    if (s.detachTimer) return;
    s.detachTimer = setTimeout(() => this.end(s, "detached"), this.opts.detachMs ?? DETACH_LIMIT_MS);
    s.detachTimer.unref();
  }

  private end(s: Session, reason: TerminalEndReason, code?: number): void {
    if (!this.sessions.delete(s.id)) return;
    if (s.detachTimer) clearTimeout(s.detachTimer);
    this.stopDrain(s);
    s.client?.send({ type: "terminal.exit", terminal: s.id, reason, ...(code !== undefined ? { code } : {}) });
    s.client = null;
    const seconds = Math.round((this.clock.now().getTime() - s.startedAt.getTime()) / 1000);
    this.note(`end ${this.who(s.peer)} workspace=${JSON.stringify(s.workspace)} reason=${reason} seconds=${seconds}`);
    if (reason !== "exited") this.kill(s.pty);
    this.onStatus();
  }

  private kill(pty: Pty): void {
    const done = new Promise<void>((resolve) => {
      const hard = setTimeout(() => pty.kill("SIGKILL"), KILL_GRACE_MS);
      const giveUp = setTimeout(resolve, 2 * KILL_GRACE_MS);
      pty.onExit(() => {
        clearTimeout(hard);
        clearTimeout(giveUp);
        resolve();
      });
    });
    this.dying.add(done);
    void done.then(() => this.dying.delete(done));
    // A paused PTY would hold its exit back.
    pty.resume();
    pty.kill("SIGHUP");
  }

  /** Ends every session and waits for the shells. */
  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    for (const s of [...this.sessions.values()]) this.end(s, "shutdown");
    await Promise.all(this.dying);
  }

  // ---- Log: who, where, when and why. Never terminal input or output. ----

  private who(peer: TerminalPeer | null): string {
    return peer ? `node=${peer.id} name=${JSON.stringify(peer.name)}` : "node=none";
  }

  private note(line: string): void {
    this.log(`${this.clock.now().toISOString()} terminal: ${line}`);
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
