// The lead's MCP server for vendor runtimes (daemon/agent-loop.md, "Vendor lead"). One Unix socket per daemon, in
// the data folder (owner-only). A vendor CLI starts `mcpBridge` as a stdio MCP server; the bridge sends a key that
// names the lead session, then MCP JSON-RPC lines flow both ways. The tools are the lead's own `LeadTool`s: this
// file only speaks the protocol (initialize, tools/list, tools/call, ping) and hands each call to the session.

import { randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LeadTool } from "../core/index.ts";
import type { McpServer } from "../workers/runtime.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});

/** The MCP server name vendors see (`mcp__oasis__…` in Claude Code). */
export const MCP_SERVER_NAME = "oasis";

/** MCP tool name for a lead tool: `oasis.ask_user` → `ask_user`; others keep their name. */
export const mcpName = (tool: string): string => tool.replace(/^oasis\./, "");

/** The lead tools a vendor gets over MCP: Oasis's own and the dedicated browser. Reading the repos and the web is the vendor's own. */
export function mcpTools(tools: readonly LeadTool[]): LeadTool[] {
  return tools.filter((t) => t.name.startsWith("oasis.") || t.name.startsWith("browser_"));
}

/** True when a vendor's tool event is a call to Oasis's MCP server (the server's own log line covers it). */
export function isOasisCall(vendorTool: string, target: string, names: ReadonlySet<string>): boolean {
  // `mcp__oasis__ask_user` (Claude Code), `oasis.ask_user` (Codex), `oasis_ask_user` or a bare `ask_user` (ACP agents).
  for (const s of [vendorTool, target]) {
    const m = /^(?:mcp_{1,2})?oasis(?:__|[._:/])(.+)$/i.exec(s);
    if (m && names.has(m[1]!)) return true;
  }
  return names.has(vendorTool);
}

/** What a session does with one call. `text` goes back to the vendor as the tool result. */
export type McpCall = (tool: LeadTool, input: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

interface Registration {
  tools: LeadTool[];
  call: McpCall;
}

/** The protocol versions this server speaks; the client's is echoed when it is one of them. */
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export class LeadMcpHost {
  private server?: Server;
  private listening?: Promise<void>;
  private readonly sessions = new Map<string, Registration>();
  private readonly conns = new Set<Socket>();
  readonly socket: string;

  constructor(dataDir: string) {
    this.socket = join(dataDir, "lead-mcp.sock");
  }

  /** Registers a session's tools and returns the stdio server a vendor starts, with its key. */
  async register(tools: LeadTool[], call: McpCall): Promise<{ key: string; server: McpServer }> {
    await this.listen();
    const key = randomUUID();
    this.sessions.set(key, { tools, call });
    return { key, server: { name: MCP_SERVER_NAME, command: process.execPath, args: [bridgePath(), this.socket, key] } };
  }

  unregister(key: string): void {
    this.sessions.delete(key);
  }

  async close(): Promise<void> {
    this.sessions.clear();
    const s = this.server;
    this.server = undefined;
    this.listening = undefined;
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    if (s) await new Promise<void>((r) => s.close(() => r()));
    rmSync(this.socket, { force: true });
  }

  private listen(): Promise<void> {
    if (this.listening) return this.listening;
    // A Unix socket path holds at most 104 bytes on macOS.
    if (Buffer.byteLength(this.socket) > 103) return Promise.reject(new Error(`socket path too long: ${this.socket}`));
    rmSync(this.socket, { force: true });
    const server = createServer((c) => this.serve(c));
    this.server = server;
    this.listening = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.socket, () => {
        chmodSync(this.socket, 0o600);
        resolve();
      });
    });
    return this.listening;
  }

  private serve(c: Socket): void {
    let buf = "";
    let reg: Registration | undefined;
    let chain = Promise.resolve();
    const send = (m: Json) => {
      if (!c.destroyed) c.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    };
    this.conns.add(c);
    c.on("close", () => this.conns.delete(c));
    c.setEncoding("utf8");
    c.on("error", () => undefined);
    c.on("data", (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let msg: Json;
        try {
          msg = obj(JSON.parse(line));
        } catch {
          send({ id: null, error: { code: -32700, message: "parse error" } });
          continue;
        }
        if (!reg) {
          reg = this.sessions.get(String(msg.oasis_key ?? ""));
          if (!reg) c.destroy();
          continue;
        }
        const r = reg;
        // One call at a time per connection, in order: the session log stays in call order.
        chain = chain.then(() => this.handle(r, msg, send)).catch(() => undefined);
      }
    });
  }

  private async handle(reg: Registration, msg: Json, send: (m: Json) => void): Promise<void> {
    const method = String(msg.method ?? "");
    const id = msg.id;
    if (id === undefined || id === null) return; // a notification (`notifications/initialized`, cancel): nothing to answer
    const params = obj(msg.params);
    const reply = (result: unknown) => send({ id, result });
    switch (method) {
      case "initialize": {
        const asked = String(params.protocolVersion ?? "");
        return reply({
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: MCP_SERVER_NAME, version: "1" },
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: reg.tools.map((t) => ({ name: mcpName(t.name), description: t.description, inputSchema: t.schema })) });
      case "tools/call": {
        const name = String(params.name ?? "");
        const tool = reg.tools.find((t) => mcpName(t.name) === name);
        if (!tool) return reply({ content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true });
        const r = await reg.call(tool, obj(params.arguments)).catch((e: unknown) => ({ text: e instanceof Error ? e.message : String(e), isError: true }));
        return reply({ content: [{ type: "text", text: r.text }], isError: r.isError });
      }
      default:
        return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  }
}

/** The bridge script beside this file: `.ts` when run from source, `.js` once built. */
export function bridgePath(): string {
  const here = fileURLToPath(import.meta.url);
  return join(here, "..", `mcpBridge${extname(here)}`);
}
