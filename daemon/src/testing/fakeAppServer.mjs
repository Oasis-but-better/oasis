#!/usr/bin/env node
// A fake `codex app-server` (JSON-RPC lines on stdio, no `jsonrpc` field) for the runtime tests. Two modes:
//
//   --replay <file>  Plays a recorded session ({dir, msg} lines, e.g. testing/fixtures/recorded/codex-appserver-approval.ndjson):
//                    each client message is answered with the recorded lines that followed it. A recorded server
//                    request (approval) is sent, then the fake waits for the client's answer before going on.
//   (scripted)       initialize, thread/start|resume, turn/start, turn/steer, turn/interrupt with these flags:
//                    --approve <command>  ask a command approval during the turn; the decision decides the outcome
//                    --hang               keep the turn open until turn/steer or turn/interrupt
//                    --fail <message>     end the turn as failed (codexErrorInfo from --fail-info)
//                    --log <file>         append every received message to the file (one JSON per line)
//
// Usage: node fakeAppServer.mjs [flags] app-server [codex -c args...]

import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name) => args.includes(name);
const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const log = flag("--log");

const rl = createInterface({ input: process.stdin });
const waitingAnswer = new Map();

const replay = flag("--replay");
if (replay) {
  const rec = readFileSync(replay, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // Blocks: each client message (out) with method, then the "in" lines up to the next client message with method.
  const blocks = [];
  let cur = null;
  for (const r of rec) {
    if (r.dir === "out" && r.msg.method) {
      cur = { method: r.msg.method, lines: [] };
      blocks.push(cur);
    } else if (r.dir === "in" && cur) cur.lines.push(r.msg);
  }
  const queue = [];
  let busy = false;
  const play = async (msg) => {
    const i = blocks.findIndex((b) => b.method === msg.method);
    if (i < 0) {
      if (msg.id !== undefined) out({ id: msg.id, result: {} });
      return;
    }
    const [b] = blocks.splice(i, 1);
    for (const line of b.lines) {
      if (line.id !== undefined && !line.method) {
        out({ ...line, id: msg.id });
      } else if (line.id !== undefined && line.method) {
        out(line);
        await new Promise((resolve) => waitingAnswer.set(String(line.id), resolve));
      } else out(line);
    }
  };
  const pump = async () => {
    if (busy) return;
    busy = true;
    while (queue.length) await play(queue.shift());
    busy = false;
  };
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (log) appendFileSync(log, line + "\n");
    if (!msg.method && msg.id !== undefined) {
      waitingAnswer.get(String(msg.id))?.(msg);
      waitingAnswer.delete(String(msg.id));
      return;
    }
    queue.push(msg);
    void pump();
  });
} else {
  const thread = "thread-0001";
  let turns = 0;
  let turn = null;
  let serverId = 100;
  const note = (method, params) => out({ method, params });
  const message = (text) => {
    const id = `msg-${Math.random().toString(36).slice(2, 8)}`;
    note("item/completed", { threadId: thread, turnId: turn, item: { type: "agentMessage", id, text, phase: "final_answer" } });
  };
  const complete = (status, error = null) => {
    note("thread/tokenUsage/updated", { threadId: thread, turnId: turn, tokenUsage: { total: {}, last: { inputTokens: 10, outputTokens: 2, reasoningOutputTokens: 0 } } });
    note("turn/completed", { threadId: thread, turn: { id: turn, items: [], status, error } });
    turn = null;
  };
  const ask = (method, params) =>
    new Promise((resolve) => {
      const id = serverId++;
      waitingAnswer.set(String(id), resolve);
      out({ id, method, params });
    });

  rl.on("line", async (line) => {
    const m = JSON.parse(line);
    if (log) appendFileSync(log, line + "\n");
    if (!m.method && m.id !== undefined) {
      waitingAnswer.get(String(m.id))?.(m);
      waitingAnswer.delete(String(m.id));
      return;
    }
    switch (m.method) {
      case "initialize":
        return out({ id: m.id, result: { userAgent: "fake/0.147.0", platformOs: "macos" } });
      case "initialized":
        return;
      case "thread/start":
      case "thread/resume":
        return out({ id: m.id, result: { thread: { id: m.params.threadId ?? thread } } });
      case "turn/start": {
        turn = `turn-${++turns}`;
        out({ id: m.id, result: { turn: { id: turn, status: "inProgress" } } });
        note("turn/started", { threadId: thread, turn: { id: turn, status: "inProgress" } });
        const text = m.params.input?.[0]?.text ?? "";
        const cmd = flag("--approve");
        if (cmd) {
          const item = { type: "commandExecution", id: "exec-1", command: `/bin/zsh -lc '${cmd}'`, status: "inProgress" };
          note("item/started", { threadId: thread, turnId: turn, item });
          const answer = await ask("item/commandExecution/requestApproval", { threadId: thread, turnId: turn, itemId: "exec-1", command: item.command, reason: "needs approval" });
          const d = answer.result?.decision;
          const accepted = d === "accept" || d === "acceptForSession" || (d && typeof d === "object");
          note("item/completed", {
            threadId: thread, turnId: turn,
            item: { ...item, status: accepted ? "completed" : "declined", exitCode: accepted ? 0 : null, aggregatedOutput: accepted ? "ran" : "" },
          });
          message(`decision=${JSON.stringify(d)}`);
          return complete("completed");
        }
        if (has("--hang")) {
          message(`working on: ${text}`);
          return;
        }
        const fail = flag("--fail");
        if (fail) return complete("failed", { message: fail, codexErrorInfo: flag("--fail-info") ?? null });
        message(`done: ${text}`);
        note("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797868653 }, secondary: null, planType: "free" } });
        return complete("completed");
      }
      case "turn/steer": {
        if (!turn || m.params.expectedTurnId !== turn) return out({ id: m.id, error: { code: -32600, message: "no active turn" } });
        out({ id: m.id, result: { turnId: turn } });
        message(`steered: ${m.params.input?.[0]?.text ?? ""}`);
        return complete("completed");
      }
      case "turn/interrupt":
        out({ id: m.id, result: {} });
        if (turn) complete("interrupted");
        return;
      default:
        if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
    }
  });
}
