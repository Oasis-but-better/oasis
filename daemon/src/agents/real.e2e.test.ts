// Real agents on this Mac, against the running DEV daemon (never the installed one). Skipped unless OASIS_E2E_REAL=1.
//   scripts/dev-daemon.sh seed && scripts/dev-daemon.sh run        (no --fake)
//   cd daemon && OASIS_E2E_REAL=1 npx vitest run src/agents/real.e2e.test.ts
// It registers a throwaway folder workspace `oasis-e2e` in the dev DB and sends one tiny job per agent.
// `OASIS_E2E_AGENTS=claude-code` limits the run to one agent.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Client } from "../inbox/testkit.ts";

const real = process.env.OASIS_E2E_REAL === "1";
const url = process.env.OASIS_E2E_URL ?? "ws://127.0.0.1:7879";
const agents = (process.env.OASIS_E2E_AGENTS ?? "claude-code,antigravity").split(",");

describe.skipIf(!real)("real agents against the dev daemon", () => {
  it.each(agents)("%s completes one thread", async (agent) => {
    if (new URL(url).port === "7878") throw new Error("refusing to run against the installed daemon (port 7878)");
    const token = readFileSync(join(homedir(), ".oasis-dev", "dev-token"), "utf8").trim();
    const folder = join(homedir(), "Scratch", "oasis-e2e");
    if (!existsSync(join(folder, ".git"))) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "README.md"), "# oasis-e2e\n\nThrowaway workspace for the real agent check.\n");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: folder });
      execFileSync("git", ["add", "."], { cwd: folder });
      execFileSync("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "commit", "-qm", "init"], { cwd: folder });
    }
    const ws = new WebSocket(url);
    await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
    const c = new Client(ws);
    c.send({ type: "hello", token, app_version: "e2e" });
    await c.until(() => c.frames.find((f) => f.type === "snapshot"), "snapshot");
    const made = await c.cmd("workspace.create", { name: "oasis-e2e", source: { kind: "folder", path: folder } });
    if (!made.ok && !/already exists/.test(made.error ?? "")) throw new Error(made.error);
    const sent = await c.cmd("inbox.send", {
      workspace: "oasis-e2e",
      agent,
      text: "Read README.md. Then use your reply tool to answer with one short sentence saying what the file is about.",
    });
    expect(sent.ok, sent.error).toBe(true);
    const id = sent.result!.thread.id as string;
    const done = await c.until(() => {
      const v = c.state("thread", id).at(-1)?.value;
      return v && ["replied", "question", "failed", "stopped"].includes(v.status) ? v : undefined;
    }, `${agent} to finish`, 6 * 60_000);
    await c.cmd("inbox.thread", { thread: id });
    const view = c.state("inbox_thread", id).at(-1)!.value as { messages: { sender: string; kind: string; body: string; synthesized: boolean }[] };
    console.log(agent, done.status, JSON.stringify(view.messages.map((m) => [m.sender, m.kind, m.synthesized, m.body.slice(0, 120)])));
    expect(["replied", "question"]).toContain(done.status);
    expect(view.messages.some((m) => m.sender === "agent" && m.body.trim() !== "")).toBe(true);
    c.close();
  }, 8 * 60_000);
});
