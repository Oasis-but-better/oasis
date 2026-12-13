import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { Store } from "./store.ts";

let dir: string;
let store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-test-"));
  store = new Store({ dataDir: dir, clock: fixedClock(), knownSecrets: () => ["topsecret-value"] });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("commands", () => {
  it("returns the first result for a duplicate id and writes nothing new", () => {
    let runs = 0;
    const run = () =>
      store.runCommand("cmd-1", (tx) => {
        runs++;
        tx.upsert("workspaces", "1", { id: "1" }, "1");
        return { n: runs };
      });
    const first = run();
    const second = run();
    expect(first).toEqual({ result: { n: 1 }, duplicate: false });
    expect(second).toEqual({ result: { n: 1 }, duplicate: true });
    expect(runs).toBe(1);
    expect(store.list("workspaces")).toHaveLength(1);
  });

  it("rejects an async fn and rolls back", () => {
    expect(() =>
      store.runCommand("cmd-3", (tx) => {
        tx.upsert("workspaces", "lost", { id: "lost" });
        return Promise.resolve(1) as never;
      }),
    ).toThrow(/synchronous/);
    expect(store.list("workspaces")).toHaveLength(0);
    expect(store.getCommandResult("cmd-3").found).toBe(false);
  });

  it("lets a handler read through the tx", () => {
    store.runCommand("cmd-4", (tx) => {
      tx.upsert("workspaces", "1", { id: "1" });
      expect(tx.get("workspaces", "1")).toEqual({ id: "1" });
    });
  });

  it("rolls back state and command id when fn throws", () => {
    expect(() =>
      store.runCommand("cmd-2", (tx) => {
        tx.upsert("workspaces", "9", { id: "9" });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.list("workspaces")).toHaveLength(0);
    expect(store.getCommandResult("cmd-2").found).toBe(false);
    expect(store.runCommand("cmd-2", () => "ok")).toEqual({ result: "ok", duplicate: false });
  });
});

describe("entities and tokens", () => {
  it("upserts, gets, lists by workspace and removes", () => {
    store.upsert("repos", "1", { id: "1", t: "a" }, "w1");
    store.upsert("repos", "2", { id: "2" }, "w2");
    store.upsert("repos", "1", { id: "1", t: "b" }, "w1");
    expect(store.get("repos", "1")).toEqual({ id: "1", t: "b" });
    expect(store.list("repos", "w1")).toHaveLength(1);
    expect(store.list("repos")).toHaveLength(2);
    store.remove("repos", "2");
    expect(store.get("repos", "2")).toBeUndefined();
  });

  it("keeps only token hashes and honors revoke", () => {
    store.addToken("h1", "iPhone");
    expect(store.isTokenValid("h1")).toBe(true);
    store.revokeToken("h1");
    expect(store.isTokenValid("h1")).toBe(false);
    expect(store.isTokenValid("nope")).toBe(false);
  });
});

describe("afterCommit", () => {
  it("runs after commit, in order, and never on rollback", () => {
    const seen: string[] = [];
    store.runCommand("ac-1", (tx) => {
      tx.afterCommit(() => seen.push("a"));
      tx.afterCommit(() => seen.push("b"));
      expect(seen).toEqual([]);
    });
    expect(seen).toEqual(["a", "b"]);
    expect(() =>
      store.transaction((tx) => {
        tx.afterCommit(() => seen.push("never"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    store.transaction(() => undefined);
    expect(seen).toEqual(["a", "b"]);
  });

  it("logs a failing hook, still commits, and runs later hooks", () => {
    const seen: string[] = [];
    const orig = console.error;
    console.error = () => undefined;
    try {
      store.transaction((tx) => {
        tx.upsert("workspaces", "9", { id: "9" }, "a");
        tx.afterCommit(() => { throw new Error("hook"); });
        tx.afterCommit(() => seen.push("ok"));
      });
    } finally {
      console.error = orig;
    }
    expect(seen).toEqual(["ok"]);
    expect(store.get("workspaces", "9")).toEqual({ id: "9" });
  });

  it("outside a transaction runs at once; a duplicate command queues nothing", () => {
    const seen: string[] = [];
    store.afterCommit(() => seen.push("now"));
    expect(seen).toEqual(["now"]);
    store.runCommand("dup", () => 1);
    store.runCommand("dup", (tx) => { tx.afterCommit(() => seen.push("dup")); return 2; });
    expect(seen).toEqual(["now"]);
  });
});

describe("migration 7: thread_handoff", () => {
  it("applies on a migration-6 database, leaves old threads NULL and takes JSON", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATIONS } = await import("./schema.ts");
    store.close();
    const db = new DatabaseSync(":memory:");
    for (const m of MIGRATIONS.filter((x) => x.id <= 6)) db.exec(m.sql);
    db.prepare("INSERT INTO threads (id, workspace, agent, title, status, created_at, updated_at) VALUES ('old', 'w', 'claude-code', 't', 'replied', 't', 't')").run();
    db.exec(MIGRATIONS.find((m) => m.id === 7)!.sql);
    const row = db.prepare("SELECT handoff_from, handoff_to FROM threads WHERE id = 'old'").get() as { handoff_from: string | null; handoff_to: string | null };
    expect(row).toEqual({ handoff_from: null, handoff_to: null });
    db.prepare("UPDATE threads SET handoff_from = ? WHERE id = 'old'").run(JSON.stringify({ machine: "m", thread: "t" }));
    expect(db.prepare("SELECT handoff_from FROM threads").get()).toEqual({ handoff_from: '{"machine":"m","thread":"t"}' });
    db.close();
    store = new Store({ dataDir: dir, clock: fixedClock(), knownSecrets: () => [] });
    expect((store.db.prepare("SELECT MAX(id) AS m FROM migrations").get() as { m: number }).m).toBe(MIGRATIONS.at(-1)!.id);
  });
});

describe("migration 9: messages_agent", () => {
  it("applies on a migration-8 database and backfills agent messages from threads.agent", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATIONS } = await import("./schema.ts");
    store.close();
    const db = new DatabaseSync(":memory:");
    for (const m of MIGRATIONS.filter((x) => x.id <= 8)) db.exec(m.sql);
    db.prepare("INSERT INTO threads (id, workspace, agent, title, status, created_at, updated_at) VALUES ('th', 'w', 'claude-code', 't', 'replied', 't', 't')").run();
    db.prepare("INSERT INTO messages (id, thread, seq, sender, kind, body, created_at) VALUES ('m1', 'th', 1, 'owner', 'ask', 'hi', 't')").run();
    db.prepare("INSERT INTO messages (id, thread, seq, sender, kind, body, created_at) VALUES ('m2', 'th', 2, 'agent', 'reply', 'hello', 't')").run();
    db.prepare("INSERT INTO messages (id, thread, seq, sender, kind, body, created_at) VALUES ('m3', 'th', 3, 'system', 'note', 'note', 't')").run();
    db.exec(MIGRATIONS.find((m) => m.id === 9)!.sql);
    const rows = db.prepare("SELECT id, agent FROM messages ORDER BY seq").all() as { id: string; agent: string | null }[];
    expect(rows).toEqual([
      { id: "m1", agent: null },
      { id: "m2", agent: "claude-code" },
      { id: "m3", agent: null },
    ]);
    db.close();
    store = new Store({ dataDir: dir, clock: fixedClock(), knownSecrets: () => [] });
    expect((store.db.prepare("SELECT MAX(id) AS m FROM migrations").get() as { m: number }).m).toBe(MIGRATIONS.at(-1)!.id);
  });
});

describe("migration 6: threads_updated_index", () => {
  it("applies on a migration-5 database and adds the index", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATIONS } = await import("./schema.ts");
    store.close();
    const db = new DatabaseSync(":memory:");
    for (const m of MIGRATIONS.filter((x) => x.id <= 5)) db.exec(m.sql);
    db.exec(MIGRATIONS.find((m) => m.id === 6)!.sql);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'threads_updated'").all();
    expect(idx).toHaveLength(1);
    db.close();
    store = new Store({ dataDir: dir, clock: fixedClock(), knownSecrets: () => [] });
  });
});

describe("migration 5: full thread titles", () => {
  it("restores titles cut at 80 characters and leaves the rest alone", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATIONS } = await import("./schema.ts");
    store.close();
    const db = new DatabaseSync(join(dir, "oasis.db"));
    const long = "In two short sentences: what does the pebble-backend repo do? Reply in Markdown.";
    const cut = `${long.slice(0, 79).trimEnd()}…`;
    const huge = "y".repeat(250);
    const add = (id: string, title: string, body: string) => {
      db.prepare("INSERT INTO threads (id, workspace, agent, title, status, created_at, updated_at) VALUES (?, 'w', 'antigravity', ?, 'replied', 't', 't')").run(id, title);
      db.prepare("INSERT INTO messages (id, thread, seq, sender, kind, body, created_at) VALUES (?, ?, 1, 'owner', 'ask', ?, 't')").run(`m-${id}`, id, body);
    };
    add("a", cut, `${long}\nsecond line`);
    add("b", `${huge.slice(0, 79)}…`, huge);
    add("c", "Fix the build", "Fix the build");
    db.exec(MIGRATIONS.find((m) => m.id === 5)!.sql);
    const title = (id: string) => (db.prepare("SELECT title FROM threads WHERE id = ?").get(id) as { title: string }).title;
    expect(title("a")).toBe(long);
    expect(title("b")).toBe(`${huge.slice(0, 79)}…`);
    expect(title("c")).toBe("Fix the build");
    db.close();
    store = new Store({ dataDir: dir, clock: fixedClock(), knownSecrets: () => [] });
  });
});
