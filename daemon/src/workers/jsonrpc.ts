// A JSON-RPC client over a child process's stdio, one JSON object per line. Codex app-server leaves out the
// `jsonrpc` field; ACP agents send `"jsonrpc":"2.0"`. Requests from the agent (permission prompts) go to `onRequest`,
// notifications to `onNotify`.

import type { Proc } from "./process.ts";
import { firstLine } from "./util.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});

export interface RpcError extends Error {
  code?: number;
  data?: unknown;
}

export interface RpcHandlers {
  onNotify(method: string, params: Json): void;
  /** Answer with a result, or throw to answer with an error. May resolve later (a user's approval). */
  onRequest(method: string, params: Json, id: number | string): Promise<unknown>;
  /** Every line in and out, for the raw log. */
  raw?(dir: "in" | "out", line: string): void;
  /** The process closed its stdout. */
  onClose?(error?: string): void;
}

export class RpcClient {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(v: Json): void; reject(e: Error): void }>();
  private closed = false;

  constructor(private readonly proc: Proc, private readonly h: RpcHandlers, private readonly jsonrpc = true) {
    void this.read();
  }

  get alive(): boolean {
    return !this.closed;
  }

  call(method: string, params: unknown): Promise<Json> {
    if (this.closed) return Promise.reject(new Error(`the agent process has ended (${method})`));
    const id = ++this.nextId;
    return new Promise<Json>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.send(params === undefined ? { method } : { method, params });
  }

  kill(): void {
    this.proc.kill();
  }

  private send(msg: Json): void {
    const line = JSON.stringify(this.jsonrpc ? { jsonrpc: "2.0", ...msg } : msg);
    this.h.raw?.("out", line);
    this.proc.write(line);
  }

  private async read(): Promise<void> {
    for await (const line of this.proc.lines) {
      this.h.raw?.("in", line);
      let m: Json;
      try {
        m = obj(JSON.parse(line));
      } catch {
        continue;
      }
      const hasMethod = typeof m.method === "string";
      if (!hasMethod && m.id !== undefined) {
        const p = this.pending.get(Number(m.id));
        if (!p) continue;
        this.pending.delete(Number(m.id));
        if (m.error) {
          const e = obj(m.error);
          const err: RpcError = new Error(typeof e.message === "string" ? e.message : JSON.stringify(m.error));
          if (typeof e.code === "number") err.code = e.code;
          if (e.data !== undefined) err.data = e.data;
          p.reject(err);
        } else p.resolve(obj(m.result));
        continue;
      }
      if (!hasMethod) continue;
      const method = m.method as string;
      const params = obj(m.params);
      if (m.id === undefined || m.id === null) {
        this.h.onNotify(method, params);
        continue;
      }
      const id = m.id as number | string;
      this.h.onRequest(method, params, id).then(
        (result) => this.send({ id, result: result ?? {} }),
        (e: unknown) => this.send({ id, error: { code: -32000, message: e instanceof Error ? e.message : String(e) } }),
      );
    }
    const exit = await this.proc.exited;
    this.closed = true;
    const err = this.proc.stderr().trim();
    const why = err ? firstLine(err, 300) : `exited ${exit.code ?? exit.signal}`;
    for (const p of this.pending.values()) p.reject(new Error(`the agent process ended: ${why}`));
    this.pending.clear();
    this.h.onClose?.(exit.code === 0 || exit.signal === "SIGTERM" ? undefined : why);
  }
}
