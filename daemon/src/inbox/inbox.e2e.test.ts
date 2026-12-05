// The whole inbox on a temp data dir: a real WebSocket server on port 0, the fake agent and the real `oasis mcp-mail` child.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startDaemon, type Daemon } from "../daemon/index.ts";
import { issueToken } from "../server/pairing.ts";
import { kit, type Client, type Kit } from "./testkit.ts";

let k: Kit;
let c: Client;

beforeEach(async () => {
  k = await kit();
  c = await k.client();
  await c.until(() => c.frames.find((f) => f.type === "snapshot"), "snapshot");
});
afterEach(async () => {
  await k.cleanup();
});

const threadView = async (id: string) => {
  const r = await c.cmd("inbox.thread", { thread: id });
  expect(r.ok).toBe(true);
  return c.state("inbox_thread", id).at(-1)!.value as { thread: any; messages: any[] };
};
const waitStatus = (id: string, status: string) =>
  c.until(() => k.daemon.inbox.thread(id)?.status === status && !k.daemon.agents.isBusy(id), `thread ${status}`);

describe("inbox end to end", () => {
  it("send, question, owner answer resumes the same session, reply with Markdown, an image and a PR link, done, reopen", async () => {
    const sent = await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "[fake:question] Deploy the app" });
    expect(sent.ok).toBe(true);
    const id = sent.result!.thread.id as string;
    expect(sent.result!.thread.title).toBe("[fake:question] Deploy the app");

    await waitStatus(id, "question");
    let v = await threadView(id);
    expect(v.thread.status).toBe("question");
    expect(v.messages.map((m) => [m.sender, m.kind])).toEqual([["owner", "ask"], ["agent", "question"]]);
    expect(v.thread.unread).toBe(1);
    const session = k.daemon.inbox.thread(id)!.session;
    expect(session).toMatch(/^fake-/);

    // The owner answers: the same vendor session resumes.
    expect((await c.cmd("inbox.reply", { thread: id, text: "staging, please" })).ok).toBe(true);
    await waitStatus(id, "replied");
    const runs = k.daemon.inbox.runsOf(id);
    expect(runs.map((r) => r.outcome)).toEqual(["asked", "replied"]);
    expect(runs[1]!.vendor_session).toBe(session);

    v = await threadView(id);
    const reply = v.messages.at(-1)!;
    expect(reply.kind).toBe("reply");
    expect(reply.pr_url).toBe("https://github.com/acme/widgets/pull/42");
    expect(reply.body).toContain("staging, please");
    expect(reply.body).toContain("| Check | Result |");
    expect(reply.attachments).toHaveLength(1);
    expect(reply.attachments[0]).toMatchObject({ mime: "image/png", width: 16, height: 12 });
    expect(reply.body).toContain(`![Before](oasis-blob:${reply.attachments[0].sha256})`);
    expect(reply.worked_ms).toBeGreaterThanOrEqual(0);
    expect(reply.synthesized).toBe(false);

    // The image comes back through blob.read.
    const sha = reply.attachments[0].sha256 as string;
    expect((await c.cmd("blob.read", { sha256: sha })).ok).toBe(true);
    const chunk = c.state("blob", `${sha}|0`).at(-1)!.value;
    expect(chunk).toMatchObject({ sha256: sha, mime: "image/png", eof: true, offset: 0 });
    expect(Buffer.from(chunk.data, "base64").subarray(1, 4).toString()).toBe("PNG");
    // A blob nobody attached cannot be read.
    expect((await c.cmd("blob.read", { sha256: "0".repeat(64) })).ok).toBe(false);

    // Mark done, then a reply to the done thread reopens it.
    expect((await c.cmd("inbox.done", { thread: id })).result!.thread.done).toBe(true);
    expect((await threadView(id)).thread.done).toBe(true);
    expect((await c.cmd("inbox.reply", { thread: id, text: "one more thing" })).result!.thread.done).toBe(false);
    await waitStatus(id, "replied");
    expect(k.daemon.inbox.runsOf(id)).toHaveLength(3);

    // The run's token is gone, its config file is deleted and its stream log is private.
    for (const r of k.daemon.inbox.runsOf(id)) {
      expect(r.token_hash).toBeNull();
      expect(existsSync(join(k.daemon.store.dataDir, "runs", r.id, "mcp.json"))).toBe(false);
      expect(readFileSync(r.log_path!, "utf8")).toContain('"type":"system"');
    }

    // Filters and pages.
    await c.cmd("inbox.threads", { workspace: "w1", filter: "all" });
    expect(c.state("inbox_threads", "w1|all|0").at(-1)!.value.threads.map((t: any) => t.id)).toEqual([id]);
    await c.cmd("inbox.threads", { workspace: "w1", filter: "done" });
    expect(c.state("inbox_threads", "w1|done|0").at(-1)!.value.threads).toEqual([]);
    await c.cmd("inbox.read", { thread: id });
    await c.cmd("inbox.threads", { workspace: "w1", filter: "unread" });
    expect(c.state("inbox_threads", "w1|unread|0").at(-1)!.value.threads).toEqual([]);
    expect(readdirSync(join(k.daemon.store.dataDir, "inbox-blobs")).length).toBe(1);
  });

  it("a thread frame is pushed on every change, and the snapshot of a new connection holds the thread", async () => {
    const id = (await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "hello" })).result!.thread.id as string;
    await waitStatus(id, "replied");
    const statuses = c.state("thread", id).map((f) => f.value.status);
    expect(statuses[0]).toBe("queued");
    expect(statuses).toContain("working");
    expect(statuses.at(-1)).toBe("replied");
    expect(c.state("message").length).toBeGreaterThanOrEqual(2);
    const c2 = await k.client();
    const snap = await c2.until(() => c2.frames.find((f) => f.type === "snapshot"), "snapshot");
    expect((snap.threads as any[]).map((t) => t.id)).toEqual([id]);
  });

  it("two images and a forward to the other agent", async () => {
    const id = (await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "[fake:reply-images] show me" })).result!.thread.id as string;
    await waitStatus(id, "replied");
    const v = await threadView(id);
    expect(v.messages.at(-1)!.attachments).toHaveLength(2);

    const fwd = await c.cmd("inbox.forward", { thread: id, agent: "antigravity", note: "take over" });
    expect(fwd.ok).toBe(true);
    const fid = fwd.result!.thread.id as string;
    expect(fwd.result!.thread.forwarded_from).toBe(id);
    await waitStatus(fid, "replied");
    const body = (await threadView(fid)).messages.at(-1)!.body as string;
    // The fake echoes the prompt: the old thread rides along as the brief.
    expect(body).toContain("Earlier in this thread");
    expect(body).toContain("show me");
  });

  it("synthesis: a run that exits without a tool call replies from its final text; a failure with no text is a system note", async () => {
    const send = async (text: string) => (await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text })).result!.thread.id as string;
    const a = await send("[fake:silent-exit] go");
    await waitStatus(a, "replied");
    expect(k.daemon.inbox.messages(a).at(-1)).toMatchObject({ kind: "reply", synthesized: true, body: "Finished without calling a tool: all checks pass." });
    expect(k.daemon.inbox.runsOf(a).map((r) => r.outcome)).toEqual(["synthesized"]);

    const q = await send("[fake:exit2] go");
    await waitStatus(q, "question");
    expect(k.daemon.inbox.messages(q).at(-1)).toMatchObject({ kind: "question", synthesized: true, body: "Which branch should I work on?" });

    const f = await send("[fake:fail] go");
    await waitStatus(f, "failed");
    expect(k.daemon.inbox.messages(f).at(-1)).toMatchObject({ sender: "system", kind: "note" });
    expect(k.daemon.inbox.messages(f).at(-1)!.body).toMatch(/^Claude stopped: .*Reply to try again\.$/);

    const d = await send("[fake:denial] go");
    await waitStatus(d, "replied");
    const notes = k.daemon.inbox.messages(d).filter((m) => m.sender === "system");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.body).toContain("Bash, Edit");
    // No thread stays working once its process has ended.
    for (const t of k.daemon.inbox.page("w1", "all").threads) expect(t.status).not.toBe("working");
  });

  it("done stops a running run", async () => {
    const id = (await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "[fake:slow] wait" })).result!.thread.id as string;
    await c.until(() => k.daemon.inbox.thread(id)?.status === "working", "working");
    expect((await c.cmd("inbox.done", { thread: id })).ok).toBe(true);
    await c.until(() => !k.daemon.agents.isBusy(id), "run gone");
    expect(k.daemon.inbox.runsOf(id).map((r) => r.outcome)).toEqual(["stopped"]);
    expect(k.daemon.inbox.view(id)).toMatchObject({ done: true, status: "stopped" });
  });

  it("restart: a run left running by a dead daemon is interrupted with a note, and a reply resumes the vendor session", async () => {
    // What a killed daemon leaves behind: a thread that is working, a running run, a vendor session.
    const { inbox, store } = k.daemon;
    const t = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "long job" });
    inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: "long job" });
    inbox.setSession(t.id, "fake-before-the-crash");
    const run = inbox.createRun(t.id, "claude-code");
    store.addToken("stale-token-hash", `agent:${run.id}`);
    inbox.startRun(run.id, { pid: 999_999, tokenHash: "stale-token-hash", logPath: "/gone" });
    inbox.setStatus(t.id, "working");
    const dataDir = store.dataDir;
    await k.daemon.close();

    const d2 = await startDaemon({
      dataDir, workspacesRoot: join(k.dir, "root"), userHome: k.dir, machine: { id: "test", name: "test", model: "Mac", version: "0.0.0" },
      port: 0, fakeAgents: true, dev: true, agentOptions: { replyGraceMs: 3000, askGraceMs: 3000, killMs: 500 },
    });
    (k as { daemon: Daemon }).daemon = d2;
    expect(d2.inbox.runsOf(t.id).map((r) => r.outcome)).toEqual(["interrupted"]);
    expect(d2.inbox.view(t.id).status).toBe("failed");
    expect(d2.inbox.messages(t.id).at(-1)).toMatchObject({ sender: "system", kind: "note" });
    expect(d2.inbox.messages(t.id).at(-1)!.body).toContain("restarted");
    expect(d2.store.isTokenValid("stale-token-hash")).toBe(false);

    const c2 = await k.client(issueToken(d2.store, "phone-2"));
    await c2.until(() => c2.frames.find((f) => f.type === "snapshot"), "snapshot");
    expect((await c2.cmd("inbox.reply", { thread: t.id, text: "carry on" })).ok).toBe(true);
    await c2.until(() => d2.inbox.thread(t.id)?.status === "replied" && !d2.agents.isBusy(t.id), "replied");
    const runs = d2.inbox.runsOf(t.id);
    expect(runs.map((r) => r.outcome)).toEqual(["interrupted", "replied"]);
    expect(runs[1]!.vendor_session).toBe("fake-before-the-crash");
  });

  it("agent_not_enabled and unknown_thread", async () => {
    expect((await c.cmd("workspace.update", { workspace: "w1", agents: { antigravity: { enabled: false } } })).ok).toBe(true);
    expect(await c.cmd("inbox.send", { workspace: "w1", agent: "antigravity", text: "hi" })).toMatchObject({ ok: false, error: "agent_not_enabled" });
    expect(await c.cmd("inbox.reply", { thread: "nope", text: "hi" })).toMatchObject({ ok: false, error: "unknown_thread" });
  });

  it("hand-over by inbox.reply: switches agent, adds note, refuses busy and disabled, runs fresh", async () => {
    const sent = await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "first turn" });
    expect(sent.ok).toBe(true);
    const id = sent.result!.thread.id as string;
    await waitStatus(id, "replied");
    const claudeSession = k.daemon.inbox.thread(id)!.session;
    expect((await threadView(id)).messages.at(-1)?.agent).toBe("claude-code");

    // Refused while queued or working.
    const busy = await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "[fake:slow] working" });
    expect(busy.ok).toBe(true);
    const busyId = busy.result!.thread.id as string;
    await c.until(() => k.daemon.inbox.thread(busyId)?.status === "working", "working");
    expect(await c.cmd("inbox.reply", { thread: busyId, text: "take over", agent: "antigravity" })).toMatchObject({ ok: false, error: "thread_busy" });
    expect((await c.cmd("inbox.done", { thread: busyId })).ok).toBe(true);
    await waitStatus(busyId, "stopped");

    // Refused when the target agent is disabled.
    expect((await c.cmd("workspace.update", { workspace: "w1", agents: { antigravity: { enabled: false } } })).ok).toBe(true);
    expect(await c.cmd("inbox.reply", { thread: id, text: "take over", agent: "antigravity" })).toMatchObject({ ok: false, error: "agent_not_enabled" });
    expect((await c.cmd("workspace.update", { workspace: "w1", agents: { antigravity: { enabled: true } } })).ok).toBe(true);

    // Hand-over switches agent, adds system note, clears session, and runs fresh on the new agent.
    const handed = await c.cmd("inbox.reply", { thread: id, text: "now antigravity", agent: "antigravity" });
    expect(handed.ok).toBe(true);
    expect(handed.result!.thread.agent).toBe("antigravity");
    await waitStatus(id, "replied");

    const v = await threadView(id);
    expect(v.thread.agent).toBe("antigravity");
    const note = v.messages.find((m) => m.sender === "system" && m.body === "Handed over to Antigravity");
    expect(note).toBeDefined();
    expect(v.messages.at(-1)?.agent).toBe("antigravity");
    const runs = k.daemon.inbox.runsOf(id);
    const lastRun = runs.at(-1)!;
    expect(lastRun.agent).toBe("antigravity");
    expect(lastRun.vendor_session).not.toBe(claudeSession);
  });

  it("inbox.reply with the thread's own agent resumes, with no note", async () => {
    const sent = await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "first turn" });
    const id = sent.result!.thread.id as string;
    await waitStatus(id, "replied");
    const session = k.daemon.inbox.thread(id)!.session;
    expect((await c.cmd("inbox.reply", { thread: id, text: "again", agent: "claude-code" })).ok).toBe(true);
    await waitStatus(id, "replied");
    const v = await threadView(id);
    expect(v.thread.agent).toBe("claude-code");
    expect(v.messages.some((m) => m.sender === "system")).toBe(false);
    expect(k.daemon.inbox.runsOf(id).at(-1)!.vendor_session).toBe(session);
  });

  it("blob.put uploads an asset for inbox.send and inbox.reply", async () => {
    const payload = Buffer.from("hello from ios\n", "utf8");
    const put = await c.cmd("blob.put", { name: "notes.txt", data: payload.toString("base64") });
    expect(put.ok).toBe(true);
    const blob = put.result!.blob as { sha256: string; name: string; mime: string; bytes: number };
    expect(blob.name).toBe("notes.txt");
    expect(blob.mime).toBe("text/plain");
    expect(blob.bytes).toBe(payload.length);

    // Missing blob fails with unknown_blob.
    const bad = await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "hi", attachments: [{ sha256: "f".repeat(64) }] });
    expect(bad).toMatchObject({ ok: false, error: "unknown_blob" });

    // Send with attachment only (empty text) uses attachment name as title.
    const sent = await c.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "", attachments: [{ sha256: blob.sha256, name: "notes.txt" }] });
    expect(sent.ok).toBe(true);
    const id = sent.result!.thread.id as string;
    expect(sent.result!.thread.title).toBe("notes.txt");
    await waitStatus(id, "replied");
    const v1 = await threadView(id);
    expect(v1.messages[0]!.attachments).toMatchObject([{ sha256: blob.sha256, name: "notes.txt", mime: "text/plain", bytes: payload.length }]);

    // Reply with attachment.
    const rep = await c.cmd("inbox.reply", { thread: id, text: "see file", attachments: [{ sha256: blob.sha256, name: "notes.txt" }] });
    expect(rep.ok).toBe(true);
    await waitStatus(id, "replied");
    const v2 = await threadView(id);
    const ownerMsgs = v2.messages.filter((m) => m.sender === "owner");
    expect(ownerMsgs).toHaveLength(2);
    expect(ownerMsgs[1]!.attachments).toHaveLength(1);
  });
});
