// `oasis mcp-mail` as a real child process against a test daemon: the three tools, bad and revoked tokens, attachment roots.

import { spawn } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mcpLaunchCommand } from "../agents/index.ts";
import { hashToken, issueToken } from "../server/pairing.ts";
import { kit, type Kit } from "../inbox/testkit.ts";
import { ASKED_TEXT, SENT_TEXT } from "./server.ts";

let k: Kit;
const opened: McpClient[] = [];

beforeEach(async () => {
  k = await kit();
});
afterEach(async () => {
  for (const c of opened.splice(0)) await c.close().catch(() => undefined);
  await k.cleanup();
});

/** A thread with a running run, as the runner would leave it, and an MCP client logged in with that run's token. */
async function agent(opts: { token?: string; text?: string } = {}) {
  const { inbox, store } = k.daemon;
  const t = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "job" });
  inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: opts.text ?? "do the job" });
  const run = inbox.createRun(t.id, "claude-code");
  const token = issueToken(store, `agent:${run.id}`);
  inbox.startRun(run.id, { pid: 1, tokenHash: hashToken(token), logPath: "/x" });
  const outDir = join(store.dataDir, "runs", run.id, "out");
  mkdirSync(outDir, { recursive: true });
  const launch = mcpLaunchCommand();
  const client = new McpClient({ name: "test-agent", version: "1" });
  await client.connect(new StdioClientTransport({
    command: launch.command,
    args: launch.args,
    env: { ...(process.env as Record<string, string>), OASIS_URL: `ws://127.0.0.1:${k.daemon.port}`, OASIS_TOKEN: opts.token ?? token, OASIS_RUN: run.id, OASIS_OUT_DIR: outDir },
  }));
  opened.push(client);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, text: r.content[0]!.text };
  };
  return { thread: t.id, run, token, outDir, call, client };
}

describe("oasis mcp-mail", () => {
  it("lists the three tools", async () => {
    const a = await agent();
    const tools = await a.client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["ask", "reply", "search_mail"]);
  });

  it("reply writes the reply, copies an attachment from the workspace into the blob store and rewrites the image link", async () => {
    const a = await agent();
    const png = join(k.folder, "shot.png");
    copyFileSync(new URL("../agents/fixtures/evidence-1.png", import.meta.url), png);
    const r = await a.call("reply", { markdown: `Done.\n\n![shot](${png})`, attachments: [png], pr_url: "https://github.com/a/b/pull/7" });
    expect(r).toEqual({ isError: false, text: SENT_TEXT });
    const m = k.daemon.inbox.messages(a.thread).at(-1)!;
    expect(m).toMatchObject({ sender: "agent", kind: "reply", pr_url: "https://github.com/a/b/pull/7" });
    expect(m.attachments).toHaveLength(1);
    expect(m.body).toBe(`Done.\n\n![shot](oasis-blob:${m.attachments[0]!.sha256})`);
    expect(k.daemon.inbox.view(a.thread).status).toBe("replied");
  });

  it("a second reply or an ask in the same run fails with already_replied", async () => {
    const a = await agent();
    await a.call("reply", { markdown: "one" });
    expect(await a.call("reply", { markdown: "two" })).toMatchObject({ isError: true, text: "already_replied" });
    expect(await a.call("ask", { markdown: "q?" })).toMatchObject({ isError: true, text: "already_replied" });
    expect(k.daemon.inbox.messages(a.thread).filter((m) => m.sender === "agent")).toHaveLength(1);
  });

  it("ask writes a question and tells the agent to stop", async () => {
    const a = await agent();
    expect(await a.call("ask", { markdown: "Which one?" })).toEqual({ isError: false, text: ASKED_TEXT });
    expect(k.daemon.inbox.messages(a.thread).at(-1)).toMatchObject({ kind: "question", body: "Which one?" });
    expect(k.daemon.inbox.view(a.thread).status).toBe("question");
  });

  it("search_mail finds earlier messages of the same workspace", async () => {
    const { inbox } = k.daemon;
    const old = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "Old release notes" });
    inbox.addMessage({ thread: old.id, sender: "agent", kind: "reply", body: "The zebra deploy finished" });
    const a = await agent();
    const r = await a.call("search_mail", { query: "zebra" });
    expect(r.isError).toBe(false);
    const hits = JSON.parse(r.text) as { thread: string; snippet: string }[];
    expect(hits.map((h) => h.thread)).toEqual([old.id]);
    expect(hits[0]!.snippet).toContain("zebra");
  });

  it("an attachment outside the workspace folder and the out dir fails, and nothing is written", async () => {
    const a = await agent();
    const r = await a.call("reply", { markdown: "x", attachments: ["/etc/hosts"] });
    expect(r).toEqual({ isError: true, text: "attachment_outside_workspace" });
    expect(k.daemon.inbox.messages(a.thread).filter((m) => m.sender === "agent")).toEqual([]);
  });

  it("an attachment in the run's out dir is allowed", async () => {
    const a = await agent();
    const f = join(a.outDir, "out.png");
    copyFileSync(new URL("../agents/fixtures/evidence-2.png", import.meta.url), f);
    expect((await a.call("reply", { markdown: "ok", attachments: [f] })).isError).toBe(false);
  });

  it("a bad token fails with an MCP error, not a crash", async () => {
    const a = await agent({ token: "not-a-token" });
    const r = await a.call("reply", { markdown: "x" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/token is not valid/);
    // The server is still alive.
    expect((await a.call("search_mail", { query: "x" })).isError).toBe(true);
  });

  it("a revoked token fails", async () => {
    const a = await agent();
    k.daemon.store.revokeToken(hashToken(a.token));
    expect(await a.call("reply", { markdown: "x" })).toMatchObject({ isError: true });
  });

  it("an unreachable daemon is an MCP error", async () => {
    const a = await agent();
    await k.daemon.server.close();
    const r = await a.call("ask", { markdown: "anyone?" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/cannot reach the daemon|closed the connection/);
  });

  it("exits when stdin closes", async () => {
    const launch = mcpLaunchCommand();
    const child = spawn(launch.command, launch.args, { env: { ...process.env, OASIS_URL: "ws://127.0.0.1:1", OASIS_TOKEN: "x" }, stdio: ["pipe", "pipe", "ignore"] });
    const code = new Promise<number | null>((r) => child.on("close", r));
    child.stdin.end();
    expect(await code).toBe(0);
  });

  it("refuses to start without its settings", async () => {
    const launch = mcpLaunchCommand();
    const env = { ...process.env } as Record<string, string | undefined>;
    delete env.OASIS_URL;
    delete env.OASIS_TOKEN;
    delete env.OASIS_RUN_CONFIG;
    const child = spawn(launch.command, launch.args, { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const code = await new Promise<number | null>((r) => child.on("close", r));
    expect(code).toBe(1);
    expect(err).toContain("OASIS_URL and OASIS_TOKEN");
  });
});

describe("agent connections", () => {
  it("get no snapshot, no state frames, and may send only agent.* commands", async () => {
    const a = await agent();
    const c = await k.client(a.token);
    c.send({ type: "command", id: "x1", cmd: "agent.search", args: { query: "job" } });
    await c.until(() => c.frames.find((f) => f.type === "ack" && f.id === "x1"), "ack");
    expect(c.frames.some((f) => f.type === "snapshot")).toBe(false);
    // A state change elsewhere is not pushed to the agent.
    const phone = await k.client();
    await phone.cmd("inbox.send", { workspace: "w1", agent: "claude-code", text: "[fake:silent-exit] hi" });
    await new Promise((r) => setTimeout(r, 300));
    expect(c.frames.some((f) => f.type === "state")).toBe(false);
    c.send({ type: "command", id: "x2", cmd: "inbox.send", args: { workspace: "w1", agent: "claude-code", text: "sneaky" } });
    await c.until(() => c.frames.find((f) => f.type === "error" && f.code === "forbidden"), "forbidden");
    await c.until(() => c.closeCode !== undefined, "close");
    expect(k.daemon.inbox.page("w1", "all").threads.some((t) => t.title === "sneaky")).toBe(false);
  });

  it("a phone token cannot send agent commands", async () => {
    const phone = await k.client();
    const r = await phone.cmd("agent.reply", { markdown: "x" });
    expect(r).toMatchObject({ ok: false, error: "agent commands need an agent token" });
  });

  it("an agent command acts on the run's own thread only: a finished run has none", async () => {
    const a = await agent();
    k.daemon.inbox.endRun(a.run.id, "replied", 0);
    expect(await a.call("reply", { markdown: "late" })).toMatchObject({ isError: true, text: "unknown_thread" });
  });
});
