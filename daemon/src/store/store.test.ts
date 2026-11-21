import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { REDACTED } from "./redact.ts";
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

const msg = (text: string) => ({ type: "user_message" as const, source: "ios", text });

describe("events", () => {
  it("assigns seq per session and replays in order", () => {
    store.appendEvent("agent:a", msg("one"));
    store.appendEvent("agent:b", msg("other"));
    store.appendEvent("agent:a", msg("two"));
    store.appendEvent("agent:a", { type: "assistant_text", text: "three" });
    const all = store.readEvents("agent:a");
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(all.map((e) => e.type)).toEqual(["user_message", "user_message", "assistant_text"]);
    expect(store.readEvents("agent:a", 2).map((e) => e.seq)).toEqual([3]);
    expect(store.readEvents("agent:b").map((e) => e.seq)).toEqual([1]);
    expect(store.lastSeq("agent:a")).toBe(3);
  });

  it("stores the line with seq, ts and session, and survives reopen", () => {
    store.appendEvent("agent:a", msg("hi"));
    store.close();
    store = new Store({ dataDir: dir });
    expect(store.readEvents("agent:a")[0]).toEqual({
      seq: 1, ts: "2026-11-21T08:32:04.000Z", session: "agent:a", type: "user_message", source: "ios", text: "hi",
    });
  });

  it("redacts before storing", () => {
    store.appendEvent("agent:a", msg("use topsecret-value and sk-abcdef123456"));
    const raw = store.db.prepare("SELECT json FROM events").get() as { json: string };
    expect(raw.json).not.toContain("topsecret-value");
    expect(raw.json).toContain(REDACTED);
  });
});

describe("commands", () => {
  it("returns the first result for a duplicate id and writes nothing new", () => {
    let runs = 0;
    const run = () =>
      store.runCommand("cmd-1", (tx) => {
        runs++;
        tx.appendEvent("agent:a", msg("sent"));
        tx.upsert("tasks", "1", { id: 1 }, "a");
        return { n: runs };
      });
    const first = run();
    const second = run();
    expect(first).toEqual({ result: { n: 1 }, duplicate: false });
    expect(second).toEqual({ result: { n: 1 }, duplicate: true });
    expect(runs).toBe(1);
    expect(store.readEvents("agent:a")).toHaveLength(1);
    expect(store.list("tasks")).toHaveLength(1);
  });

  it("rejects an async fn and rolls back", () => {
    expect(() =>
      store.runCommand("cmd-3", (tx) => {
        tx.appendEvent("agent:a", msg("lost"));
        return Promise.resolve(1) as never;
      }),
    ).toThrow(/synchronous/);
    expect(store.readEvents("agent:a")).toHaveLength(0);
    expect(store.getCommandResult("cmd-3").found).toBe(false);
  });

  it("lets a handler read through the tx", () => {
    store.runCommand("cmd-4", (tx) => {
      tx.upsert("tasks", "1", { id: 1 });
      tx.appendEvent("agent:a", msg("x"));
      expect(tx.get("tasks", "1")).toEqual({ id: 1 });
      expect(tx.readEvents("agent:a")).toHaveLength(1);
    });
  });

  it("rolls back events, state and command id when fn throws", () => {
    expect(() =>
      store.runCommand("cmd-2", (tx) => {
        tx.appendEvent("agent:a", msg("lost"));
        tx.upsert("tasks", "9", { id: 9 });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.readEvents("agent:a")).toHaveLength(0);
    expect(store.list("tasks")).toHaveLength(0);
    expect(store.getCommandResult("cmd-2").found).toBe(false);
    // The id is free again, so a retry applies.
    expect(store.runCommand("cmd-2", () => "ok")).toEqual({ result: "ok", duplicate: false });
  });
});

describe("entities, tokens, blobs", () => {
  it("upserts, gets, lists by workspace and removes", () => {
    store.upsert("tasks", "1", { id: 1, t: "a" }, "w1");
    store.upsert("tasks", "2", { id: 2 }, "w2");
    store.upsert("tasks", "1", { id: 1, t: "b" }, "w1");
    expect(store.get("tasks", "1")).toEqual({ id: 1, t: "b" });
    expect(store.list("tasks", "w1")).toHaveLength(1);
    expect(store.list("tasks")).toHaveLength(2);
    store.remove("tasks", "2");
    expect(store.get("tasks", "2")).toBeUndefined();
  });

  it("keeps only token hashes and honors revoke", () => {
    store.addToken("h1", "iPhone");
    expect(store.isTokenValid("h1")).toBe(true);
    store.revokeToken("h1");
    expect(store.isTokenValid("h1")).toBe(false);
    expect(store.isTokenValid("nope")).toBe(false);
  });

  it("stores blobs as files and redacts strings", () => {
    const id = store.putBlob("spill", "out topsecret-value end");
    expect(store.getBlob(id)?.toString()).toBe(`out ${REDACTED} end`);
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
        tx.upsert("tasks", "9", { id: 9 }, "a");
        tx.afterCommit(() => { throw new Error("hook"); });
        tx.afterCommit(() => seen.push("ok"));
      });
    } finally {
      console.error = orig;
    }
    expect(seen).toEqual(["ok"]);
    expect(store.get("tasks", "9")).toEqual({ id: 9 });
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
