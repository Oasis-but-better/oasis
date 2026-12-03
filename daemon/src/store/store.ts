// The Store: one SQLite file per Mac (node:sqlite) plus a blobs folder, in the data dir.
// Default data dir is ~/.oasis; OASIS_HOME overrides it. Tests must pass a temp dir.

import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { systemClock } from "../core/clock.ts";
import type { Clock } from "../core/interfaces.ts";
import { MIGRATIONS } from "./schema.ts";
import { redact, redactDeep } from "./redact.ts";

export type EntityTable = "workspaces" | "repos" | "tasks" | "prs" | "plans" | "limits" | "settings";
const ENTITY_TABLES: readonly EntityTable[] = ["workspaces", "repos", "tasks", "prs", "plans", "limits", "settings"];

export interface StoreOptions {
  /** Data dir. Default: $OASIS_HOME or ~/.oasis. */
  dataDir?: string;
  clock?: Clock;
  /** Current secret values to scrub from everything stored. Called on each write. */
  knownSecrets?: () => readonly string[];
}

export interface TokenRow {
  hash: string;
  device: string;
  created_at: string;
  revoked_at: string | null;
}

/** One Tailscale node that asked for a terminal. `node` is its StableID. */
export interface TerminalNodeRow {
  node: string;
  name: string;
  status: "pending" | "approved" | "revoked";
  requested_at: string;
  decided_at: string | null;
}

function isThenable(x: unknown): boolean {
  return !!x && (typeof x === "object" || typeof x === "function") && typeof (x as { then?: unknown }).then === "function";
}

export function defaultDataDir(): string {
  return process.env.OASIS_HOME ?? join(homedir(), ".oasis");
}

/** Operations allowed inside a transaction. The Store itself has the same methods. */
export interface Tx {
  upsert(table: EntityTable, id: string, value: unknown, workspace?: string | null): void;
  remove(table: EntityTable, id: string): void;
  get<T = unknown>(table: EntityTable, id: string): T | undefined;
  /** Run fn once the outermost transaction commits. Never on rollback. A throw in fn is logged, not rethrown. */
  afterCommit(fn: () => void): void;
}

export class Store implements Tx {
  readonly dataDir: string;
  readonly db: DatabaseSync;
  private readonly clock: Clock;
  private readonly knownSecrets: () => readonly string[];
  private depth = 0;
  private afterQueue: (() => void)[] = [];

  constructor(opts: StoreOptions = {}) {
    this.dataDir = opts.dataDir ?? defaultDataDir();
    this.clock = opts.clock ?? systemClock;
    this.knownSecrets = opts.knownSecrets ?? (() => []);
    mkdirSync(this.dataDir, { recursive: true });
    mkdirSync(join(this.dataDir, "blobs"), { recursive: true });
    this.db = new DatabaseSync(join(this.dataDir, "oasis.db"));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  /** Redacts text the way every stored value is redacted (known secrets and secret shapes). */
  scrub(text: string): string {
    return redact(text, this.knownSecrets());
  }

  close(): void {
    this.db.close();
  }

  private now(): string {
    return this.clock.now().toISOString();
  }

  private migrate(): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
    const done = new Set(
      (this.db.prepare("SELECT id FROM migrations").all() as { id: number }[]).map((r) => r.id),
    );
    for (const m of MIGRATIONS) {
      if (done.has(m.id)) continue;
      this.transaction(() => {
        this.db.exec(m.sql);
        this.db.prepare("INSERT INTO migrations (id, name, applied_at) VALUES (?, ?, ?)").run(m.id, m.name, this.now());
      });
    }
  }

  // ---- Transactions ----

  /** Run fn in one transaction. A throw rolls everything back. Nested calls join the outer one. */
  transaction<T>(fn: (tx: Tx) => T): T {
    if (this.depth > 0) return fn(this);
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    let out: T;
    try {
      out = fn(this);
      this.db.exec("COMMIT");
    } catch (e) {
      this.afterQueue = [];
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.depth--;
    }
    const queue = this.afterQueue;
    this.afterQueue = [];
    for (const f of queue) {
      try {
        f();
      } catch (err) {
        console.error("afterCommit hook failed:", err);
      }
    }
    return out;
  }

  afterCommit(fn: () => void): void {
    if (this.depth > 0) this.afterQueue.push(fn);
    else {
      try {
        fn();
      } catch (err) {
        console.error("afterCommit hook failed:", err);
      }
    }
  }

  /**
   * Apply a command once. Writes the command id, its result and everything fn writes in one transaction.
   * A repeated id returns the first result and runs nothing.
   * fn must be synchronous: a returned promise throws (and rolls back), because the transaction
   * would commit before it settled. Do async work first, then call runCommand with the sync part.
   */
  runCommand<T>(id: string, fn: (tx: Tx) => T): { result: T; duplicate: boolean } {
    return this.transaction((tx) => {
      const prior = this.db.prepare("SELECT result FROM commands WHERE id = ?").get(id) as { result: string } | undefined;
      if (prior) return { result: JSON.parse(prior.result) as T, duplicate: true };
      const result = fn(tx);
      if (isThenable(result)) throw new TypeError("runCommand: fn must be synchronous (it returned a promise)");
      const json = JSON.stringify(redactDeep(result ?? null, this.knownSecrets()));
      this.db.prepare("INSERT INTO commands (id, result, created_at) VALUES (?, ?, ?)").run(id, json, this.now());
      return { result: JSON.parse(json) as T, duplicate: false };
    });
  }

  getCommandResult(id: string): { found: boolean; result?: unknown } {
    const r = this.db.prepare("SELECT result FROM commands WHERE id = ?").get(id) as { result: string } | undefined;
    return r ? { found: true, result: JSON.parse(r.result) } : { found: false };
  }

  // ---- Entities ----

  private table(t: EntityTable): EntityTable {
    if (!ENTITY_TABLES.includes(t)) throw new Error(`unknown entity table: ${t}`);
    return t;
  }

  upsert(table: EntityTable, id: string, value: unknown, workspace: string | null = null): void {
    const json = JSON.stringify(redactDeep(value, this.knownSecrets()));
    this.db
      .prepare(
        `INSERT INTO ${this.table(table)} (id, workspace, json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET workspace = excluded.workspace, json = excluded.json, updated_at = excluded.updated_at`,
      )
      .run(id, workspace, json, this.now());
  }

  get<T = unknown>(table: EntityTable, id: string): T | undefined {
    const r = this.db.prepare(`SELECT json FROM ${this.table(table)} WHERE id = ?`).get(id) as { json: string } | undefined;
    return r ? (JSON.parse(r.json) as T) : undefined;
  }

  list<T = unknown>(table: EntityTable, workspace?: string): T[] {
    const rows = (
      workspace === undefined
        ? this.db.prepare(`SELECT json FROM ${this.table(table)} ORDER BY rowid`).all()
        : this.db.prepare(`SELECT json FROM ${this.table(table)} WHERE workspace = ? ORDER BY rowid`).all(workspace)
    ) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as T);
  }

  remove(table: EntityTable, id: string): void {
    this.db.prepare(`DELETE FROM ${this.table(table)} WHERE id = ?`).run(id);
  }

  // ---- Tokens (hash only; the token itself is never stored) ----

  addToken(hash: string, device: string): void {
    this.db.prepare("INSERT INTO tokens (hash, device, created_at) VALUES (?, ?, ?)").run(hash, device, this.now());
  }

  /** The device name a token was issued to, or undefined. */
  tokenDevice(hash: string): string | undefined {
    const r = this.db.prepare("SELECT device FROM tokens WHERE hash = ?").get(hash) as { device: string } | undefined;
    return r?.device;
  }

  isTokenValid(hash: string): boolean {
    const r = this.db.prepare("SELECT revoked_at FROM tokens WHERE hash = ?").get(hash) as { revoked_at: string | null } | undefined;
    return !!r && r.revoked_at === null;
  }

  revokeToken(hash: string): void {
    this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE hash = ? AND revoked_at IS NULL").run(this.now(), hash);
  }

  listTokens(): TokenRow[] {
    return this.db.prepare("SELECT hash, device, created_at, revoked_at FROM tokens ORDER BY created_at").all() as unknown as TokenRow[];
  }

  // ---- Phone terminal access (default off, default deny) ----

  terminalEnabled(): boolean {
    const r = this.db.prepare("SELECT enabled FROM terminal_state WHERE id = 1").get() as { enabled: number } | undefined;
    return r?.enabled === 1;
  }

  setTerminalEnabled(on: boolean): void {
    this.db
      .prepare("INSERT INTO terminal_state (id, enabled) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled")
      .run(on ? 1 : 0);
  }

  terminalNode(node: string): TerminalNodeRow | undefined {
    return this.db.prepare("SELECT * FROM terminal_nodes WHERE node = ?").get(node) as unknown as TerminalNodeRow | undefined;
  }

  listTerminalNodes(): TerminalNodeRow[] {
    return this.db.prepare("SELECT * FROM terminal_nodes ORDER BY requested_at").all() as unknown as TerminalNodeRow[];
  }

  /** Records a first request. A node already known keeps its status. */
  requestTerminal(node: string, name: string): void {
    this.db
      .prepare(
        `INSERT INTO terminal_nodes (node, name, status, requested_at) VALUES (?, ?, 'pending', ?)
         ON CONFLICT(node) DO UPDATE SET name = excluded.name`,
      )
      .run(node, name, this.now());
  }

  decideTerminalNode(node: string, status: "approved" | "revoked"): void {
    this.db.prepare("UPDATE terminal_nodes SET status = ?, decided_at = ? WHERE node = ?").run(status, this.now(), node);
  }
}
