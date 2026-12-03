// Test helpers for the inbox: a daemon on a temp dir and port 0, a workspace, and a small WebSocket client.

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startDaemon, type Daemon, type DaemonOptions } from "../daemon/index.ts";
import { issueToken } from "../server/pairing.ts";

export interface Kit {
  dir: string;
  folder: string;
  daemon: Daemon;
  token: string;
  client(token?: string): Promise<Client>;
  cleanup(): Promise<void>;
}

export class Client {
  frames: Record<string, unknown>[] = [];
  closeCode: number | undefined;
  constructor(readonly ws: WebSocket) {
    ws.on("message", (d) => this.frames.push(JSON.parse(d.toString()) as Record<string, unknown>));
    ws.on("close", (code) => (this.closeCode = code));
  }
  send(f: unknown): void {
    this.ws.send(JSON.stringify(f));
  }
  async until<T>(pred: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const v = pred();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timeout waiting for ${what}; frames: ${JSON.stringify(this.frames).slice(0, 800)}`);
  }
  /** Sends a command and waits for its ack. */
  async cmd(cmd: string, args: Record<string, unknown>): Promise<{ ok: boolean; error?: string; result?: Record<string, any> }> {
    const id = `c${Math.random().toString(36).slice(2)}`;
    this.send({ type: "command", id, cmd, args });
    const ack = await this.until(() => this.frames.find((f) => f.type === "ack" && f.id === id), `ack of ${cmd}`);
    return ack as { ok: boolean; error?: string; result?: Record<string, any> };
  }
  state(entity: string, id?: string): Record<string, any>[] {
    return this.frames.filter((f) => f.type === "state" && f.entity === entity && (id === undefined || f.id === id)) as Record<string, any>[];
  }
  close(): void {
    this.ws.close();
  }
}

export async function kit(opts: Partial<DaemonOptions> = {}): Promise<Kit> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "oasis-inbox-")));
  const folder = join(dir, "ws-folder");
  mkdirSync(folder, { recursive: true });
  const daemon = await startDaemon({
    dataDir: join(dir, "data"),
    workspacesRoot: join(dir, "root"),
    userHome: dir,
    machine: { id: "test", name: "test", model: "Mac", version: "0.0.0" },
    port: 0,
    fakeAgents: true,
    dev: true,
    agentOptions: { replyGraceMs: 3000, askGraceMs: 3000, killMs: 500 },
    ...opts,
  });
  const token = issueToken(daemon.store, "test-phone");
  const clients: Client[] = [];
  const connect = async (tok = token): Promise<Client> => {
    const ws = new WebSocket(`ws://127.0.0.1:${k.daemon.port}`);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    const c = new Client(ws);
    clients.push(c);
    c.send({ type: "hello", token: tok, app_version: "test" });
    return c;
  };
  const k: Kit = {
    dir,
    folder,
    daemon,
    token,
    client: connect,
    async cleanup() {
      for (const c of clients) c.close();
      await k.daemon.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  // One folder workspace, `w1`.
  const c = await connect();
  await c.until(() => c.frames.find((f) => f.type === "snapshot"), "snapshot");
  const ack = await c.cmd("workspace.create", { name: "w1", source: { kind: "folder", path: folder } });
  if (!ack.ok) throw new Error(`workspace.create failed: ${ack.error}`);
  return k;
}
