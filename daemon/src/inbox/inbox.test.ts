import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBus } from "../core/bus.ts";
import { fixedClock } from "../core/clock.ts";
import type { BusTopics } from "../core/interfaces.ts";
import { parseCommandFrame } from "../contract/guards.ts";
import { Store } from "../store/index.ts";
import { MIGRATIONS } from "../store/schema.ts";
import { InboxStore } from "./store.ts";
import { leadPreviewOf, previewOf, titleOf } from "./status.ts";

let dir: string;
let store: Store;
let clock: ReturnType<typeof fixedClock>;
let inbox: InboxStore;
let frames: { entity: string; id: string; value: any }[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-inbox-unit-"));
  clock = fixedClock("2026-12-03T10:00:00.000Z");
  store = new Store({ dataDir: dir, clock, knownSecrets: () => ["topsecret-value"] });
  const bus = createBus<BusTopics>();
  frames = [];
  bus.on("state", (f) => frames.push(f as never));
  inbox = new InboxStore(store, clock, bus);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const mk = (title = "t", ws = "w1") => inbox.createThread({ workspace: ws, agent: "claude-code", title });

describe("migration 4", () => {
  it("creates the inbox tables and records itself", () => {
    const tables = (store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ["threads", "messages", "attachments", "runs"]) expect(tables).toContain(t);
    expect((store.db.prepare("SELECT MAX(id) AS m FROM migrations").get() as { m: number }).m).toBe(9);
  });

  it("migration 8 strips backticks from titles starting with Handed over from ", () => {
    const a = mk("Handed over from `MacBook Pro`: fix `foo`");
    const b = mk("Fix `foo` in README");
    const c = mk("handed over from `x`");
    const m8 = MIGRATIONS.find((m) => m.id === 8)!;
    store.db.exec(m8.sql);
    expect(inbox.thread(a.id)!.title).toBe("Handed over from MacBook Pro: fix foo");
    expect(inbox.thread(b.id)!.title).toBe("Fix `foo` in README");
    expect(inbox.thread(c.id)!.title).toBe("handed over from `x`");
  });

  it("rejects an unknown status or sender", () => {
    const t = mk();
    expect(() => store.db.prepare("UPDATE threads SET status = 'nope' WHERE id = ?").run(t.id)).toThrow();
    expect(() => inbox.addMessage({ thread: t.id, sender: "bot" as never, kind: "ask", body: "x" })).toThrow();
  });
});

describe("titles and previews", () => {
  it("titles are the first line, 80 characters at most", () => {
    expect(titleOf("\n\n  Fix the build  \nmore")).toBe("Fix the build");
    expect(titleOf("x".repeat(300)).length).toBe(200);
    expect(titleOf(`${"word ".repeat(60)}end`)).toBe("word ".repeat(40).trimEnd());
    expect(titleOf("In two short sentences: what does the pebble-backend repo do? Reply in Markdown.")).toBe("In two short sentences: what does the pebble-backend repo do? Reply in Markdown.");
    expect(titleOf("   ")).toBe("Untitled");
  });

  it("previews are plain text of at most 140 characters", () => {
    expect(previewOf("# Done\n\n- [x] **Fixed** the [bug](http://e.com)\n\n![shot](oasis-blob:abc)\n\n```ts\nconst a = 1;\n```")).toBe("Done · Fixed the bug · shot · const a = 1;");
    expect(previewOf("## Repos\n- pebble-backend: main\n- pebble-swift: fix/prune-past-days")).toBe("Repos · pebble-backend: main · pebble-swift: fix/prune-past-days");
    expect(previewOf("One line\nwraps here.")).toBe("One line wraps here.");
    expect(previewOf("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a b 1 2");
    expect(previewOf("word ".repeat(100))).toBe("word ".repeat(28).trimEnd());
    expect(previewOf(`${"A short first sentence here. ".repeat(3)}${"x ".repeat(80)}`)).toBe("A short first sentence here. ".repeat(3).trimEnd());
    expect(previewOf("word ".repeat(100))).not.toContain("…");
  });

  it("thread previews take the lead paragraphs and skip tables, code and images", () => {
    expect(leadPreviewOf("Done. You said: Fix it\n\n| Check | Result |\n|---|---|\n| tests | pass |\n\n- [x] Fix the bug\n\n```ts\nconst a = 1;\n```")).toBe("Done. You said: Fix it");
    expect(leadPreviewOf("![shot](oasis-blob:abc)\n\nHere is the **result**.\n\n```\ncode\n```\n\nmore")).toBe("Here is the result.");
    expect(leadPreviewOf("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a b 1 2");
  });

  it("cuts previews at a word boundary before the limit without an ellipsis (U7)", () => {
    const long = `${"alpha ".repeat(22)}supercalifragilisticexpialidocious`;
    const p = previewOf(long);
    expect(p.length).toBeLessThanOrEqual(140);
    expect(p).toBe("alpha ".repeat(22).trimEnd());
    expect(p).not.toContain("…");
    expect(leadPreviewOf(`${long}\n\n\`\`\`\ncode\n\`\`\``)).toBe(p);
  });
});

describe("threads and messages", () => {
  it("numbers messages, counts unread, and projects last, worked_ms and pr_url", () => {
    const t = mk("Ship it");
    inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: "ship it" });
    expect(inbox.view(t.id).unread).toBe(0);
    const r = inbox.addMessage({ thread: t.id, sender: "agent", kind: "reply", body: "Done.\n\nSee the PR", prUrl: "https://github.com/a/b/pull/1", workedMs: 840_000 });
    expect(r.seq).toBe(2);
    const v = inbox.view(t.id);
    expect(v).toMatchObject({ unread: 1, status: "queued", done: false, worked_ms: 840_000, pr_url: "https://github.com/a/b/pull/1" });
    expect(v.last).toMatchObject({ sender: "agent", kind: "reply", preview: "Done. See the PR" });
    expect(inbox.markRead(t.id)).toEqual([r.id]);
    expect(inbox.view(t.id).unread).toBe(0);
    expect(inbox.markRead(t.id)).toEqual([]);
  });

  it("redacts secrets in bodies, titles and PR links", () => {
    const t = mk("key topsecret-value");
    const m = inbox.addMessage({ thread: t.id, sender: "agent", kind: "reply", body: "token sk-abcdefghijkl and topsecret-value", prUrl: "https://x/topsecret-value" });
    expect(m.body).toBe("token [redacted] and [redacted]");
    expect(m.pr_url).toBe("https://x/[redacted]");
    expect(inbox.view(t.id).title).toBe("key [redacted]");
  });

  it("stores attachments with the message", () => {
    const t = mk();
    const m = inbox.addMessage({
      thread: t.id, sender: "agent", kind: "reply", body: "x",
      attachments: [{ sha256: "a".repeat(64), name: "a.png", mime: "image/png", bytes: 78, width: 16, height: 12 }],
    });
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments[0]).toMatchObject({ sha256: "a".repeat(64), width: 16, height: 12 });
    expect(inbox.blobReferenced("a".repeat(64))).toBe(true);
    expect(inbox.blobReferenced("b".repeat(64))).toBe(false);
  });

  it("round-trips handoff_from and handoff_to; a thread without them shows neither", () => {
    const plain = mk("plain");
    expect(inbox.view(plain.id)).not.toHaveProperty("handoff_from");
    expect(inbox.view(plain.id)).not.toHaveProperty("handoff_to");
    const t = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "from there", handoffFrom: { machine: "studio", thread: "src-1" } });
    expect(inbox.view(t.id).handoff_from).toEqual({ machine: "studio", thread: "src-1" });
    inbox.setHandoffTo(t.id, { machine: "mini", thread: "dst-9" });
    expect(inbox.view(t.id).handoff_to).toEqual({ machine: "mini", thread: "dst-9" });
    expect(inbox.page("w1", "all").threads.find((x) => x.id === t.id)?.handoff_from?.machine).toBe("studio");
  });

  it("hasActiveRun is true for a queued or running run of the workspace only", () => {
    const t = mk("a", "w1");
    expect(inbox.hasActiveRun("w1")).toBe(false);
    const r = inbox.createRun(t.id, "claude-code");
    expect(inbox.hasActiveRun("w1")).toBe(true);
    expect(inbox.hasActiveRun("w2")).toBe(false);
    inbox.startRun(r.id, { pid: 1, tokenHash: "x", logPath: "/x" });
    expect(inbox.hasActiveRun("w1")).toBe(true);
    inbox.endRun(r.id, "replied", 0);
    expect(inbox.hasActiveRun("w1")).toBe(false);
  });

  it("emits thread and message frames after publish", () => {
    const t = mk();
    const m = inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: "hi" });
    inbox.publish(undefined, t.id, [m]);
    expect(frames.map((f) => f.entity)).toEqual(["thread", "message"]);
    expect(frames[0]!.value.id).toBe(t.id);
  });
});

describe("pages and filters", () => {
  it("all excludes done, done lists only done, unread finds unread agent messages", () => {
    const a = mk("a");
    clock.advance(1000);
    const b = mk("b");
    clock.advance(1000);
    const c = mk("c");
    inbox.addMessage({ thread: b.id, sender: "agent", kind: "reply", body: "r" });
    inbox.setDone(c.id, true);
    expect(inbox.page("w1", "all").threads.map((t) => t.title)).toEqual(["b", "a"]);
    expect(inbox.page("w1", "done").threads.map((t) => t.title)).toEqual(["c"]);
    expect(inbox.page("w1", "unread").threads.map((t) => t.id)).toEqual([b.id]);
    expect(inbox.page("w2", "all").threads).toEqual([]);
    expect(a.id).toBeTruthy();
  });

  it("without a workspace, pages threads of every workspace newest first for each filter", () => {
    const a = mk("a");
    clock.advance(1000);
    const b2 = inbox.createThread({ workspace: "w2", agent: "claude-code", title: "b2" });
    clock.advance(1000);
    const c = mk("c");
    inbox.addMessage({ thread: b2.id, sender: "agent", kind: "reply", body: "r" });
    inbox.setDone(c.id, true);
    expect(inbox.page(undefined, "all").threads.map((t) => t.title)).toEqual(["b2", "a"]);
    expect(inbox.page(undefined, "done").threads.map((t) => t.title)).toEqual(["c"]);
    expect(inbox.page(undefined, "unread").threads.map((t) => t.id)).toEqual([b2.id]);
    expect(inbox.page(undefined, "all").workspace).toBeUndefined();
    expect(inbox.page("w1", "all").workspace).toBe("w1");
  });

  it("without a workspace, the cursor walks 51 threads across two workspaces with no overlap", () => {
    for (let i = 0; i < 51; i++) {
      inbox.createThread({ workspace: i % 2 ? "w2" : "w1", agent: "claude-code", title: `t${i}` });
      clock.advance(10);
    }
    const p1 = inbox.page(undefined, "all");
    expect(p1.threads).toHaveLength(50);
    expect(p1.threads[0]!.title).toBe("t50");
    expect(p1.next_cursor).toBeTruthy();
    const p2 = inbox.page(undefined, "all", p1.next_cursor);
    expect(p2.threads.map((t) => t.title)).toEqual(["t0"]);
    expect(p2.next_cursor).toBeUndefined();
  });

  it("pages 50 at a time with a cursor, newest first, no overlap", () => {
    for (let i = 0; i < 55; i++) {
      mk(`t${i}`);
      clock.advance(10);
    }
    const p1 = inbox.page("w1", "all");
    expect(p1.threads).toHaveLength(50);
    expect(p1.threads[0]!.title).toBe("t54");
    expect(p1.next_cursor).toBeTruthy();
    const p2 = inbox.page("w1", "all", p1.next_cursor);
    expect(p2.threads.map((t) => t.title)).toEqual(["t4", "t3", "t2", "t1", "t0"]);
    expect(p2.next_cursor).toBeUndefined();
  });

  it("the snapshot holds open threads and done threads of the last 7 days", () => {
    const old = mk("old done");
    inbox.setDone(old.id, true);
    clock.advance(8 * 86_400_000);
    const open = mk("open");
    const recent = mk("recent done");
    inbox.setDone(recent.id, true);
    const titles = inbox.snapshotThreads().map((t) => t.title);
    expect(titles).toContain("open");
    expect(titles).toContain("recent done");
    expect(titles).not.toContain("old done");
    expect(open.id).toBeTruthy();
  });
});

describe("search", () => {
  it("finds messages and titles in the same workspace only", () => {
    const a = mk("Deploy plan");
    inbox.addMessage({ thread: a.id, sender: "agent", kind: "reply", body: "The staging deploy is green" });
    const other = mk("Deploy elsewhere", "w2");
    inbox.addMessage({ thread: other.id, sender: "agent", kind: "reply", body: "staging here too" });
    const hits = inbox.search("w1", "staging");
    expect(hits.map((h) => h.thread)).toEqual([a.id]);
    expect(hits[0]!.snippet).toContain("staging");
    expect(inbox.search("w1", "Deploy").length).toBeGreaterThan(0);
    expect(inbox.search("w1", "100%_")).toEqual([]);
  });

  it("searches every workspace when none is given, and carries the workspace", () => {
    const a = mk("One");
    inbox.addMessage({ thread: a.id, sender: "agent", kind: "reply", body: "Django migration done" });
    const b = mk("Two", "w2");
    inbox.addMessage({ thread: b.id, sender: "agent", kind: "reply", body: "django admin ready" });
    const hits = inbox.search(undefined, "Django");
    expect(hits.map((h) => h.workspace).sort()).toEqual(["w1", "w2"]);
    expect(inbox.search("w2", "Django").map((h) => h.thread)).toEqual([b.id]);
  });

  it("escapes % and _ as literals", () => {
    const a = mk("Rates");
    inbox.addMessage({ thread: a.id, sender: "agent", kind: "reply", body: "growth was 100% in a_b" });
    inbox.addMessage({ thread: a.id, sender: "agent", kind: "reply", body: "growth was 1000 in axb" });
    expect(inbox.search(undefined, "100%")).toHaveLength(1);
    expect(inbox.search(undefined, "a_b")).toHaveLength(1);
    expect(inbox.search(undefined, "%")).toHaveLength(1);
  });

  it("guards inbox.search: empty and over-long queries are rejected", () => {
    const frame = (args: unknown) => parseCommandFrame({ type: "command", id: "1", cmd: "inbox.search", args });
    expect(frame({ query: "django" }).ok).toBe(true);
    expect(frame({ query: "django", workspace: "w1", limit: 50 }).ok).toBe(true);
    expect(frame({ query: "" }).ok).toBe(false);
    expect(frame({ query: "   " }).ok).toBe(false);
    expect(frame({ query: "x".repeat(501) }).ok).toBe(false);
    expect(frame({ query: "x", limit: 51 }).ok).toBe(false);
    expect(frame({ query: "x", limit: 0 }).ok).toBe(false);
  });
});

describe("runs", () => {
  it("sums run time since the owner's last message", () => {
    const t = mk();
    inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: "go" });
    clock.advance(1000);
    const r1 = inbox.createRun(t.id, "claude-code");
    inbox.startRun(r1.id, { pid: 1, tokenHash: "h", logPath: "/l" });
    clock.advance(60_000);
    inbox.endRun(r1.id, "asked", 0);
    expect(inbox.workedSinceOwner(t.id)).toBe(60_000);
    // A new owner message resets it; a running run counts up to now.
    clock.advance(1000);
    inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: "again" });
    clock.advance(1000);
    const r2 = inbox.createRun(t.id, "claude-code");
    inbox.startRun(r2.id, { pid: 2, tokenHash: "h", logPath: "/l" });
    clock.advance(5000);
    expect(inbox.workedSinceOwner(t.id)).toBe(5000);
    expect(inbox.runningRuns().map((r) => r.id)).toEqual([r2.id]);
    expect(inbox.sessionView(t.id, "/w").runs.map((r) => r.state)).toEqual(["ended", "running"]);
  });
});
