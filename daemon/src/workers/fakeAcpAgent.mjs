#!/usr/bin/env node
// Test only: a fake `agy acp`. Answers JSON-RPC requests on stdin. `session/prompt` replays the
// `session/update` notifications of a recorded ACP file, then its prompt result.
//
//   node fakeAcpAgent.mjs <recorded-acp.ndjson> [--fail-prompt "<message>"] [--permission "<command>"]
//
// `--permission` makes the first prompt ask `session/request_permission` for that command (and report
// the rejection as the tool result) instead of replaying the file.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const file = args.find((a) => a.endsWith(".ndjson"));
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const recorded = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.dir === "in").map((r) => r.msg);
const updates = recorded.filter((m) => m.method === "session/update");
const results = recorded.filter((m) => m.result !== undefined && m.method === undefined);
const byOrder = { initialize: results[0], "session/new": results[1], "session/set_mode": results[2], "session/prompt": results[3] };

const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
let sessionId = "sess-fake";
let prompts = 0;
let permissionWaiter = null;

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === undefined && m.id !== undefined && permissionWaiter) {
    permissionWaiter(m);
    return;
  }
  if (m.method === "session/cancel") return;
  if (m.method === "session/prompt") {
    prompts += 1;
    void (async () => {
      const failure = opt("--fail-prompt");
      if (failure) return out({ id: m.id, error: { code: -32000, message: failure } });
      const cmd = opt("--permission");
      if (cmd && prompts === 1) {
        out({
          id: 9001, method: "session/request_permission",
          params: {
            sessionId, toolCall: { toolCallId: "call_perm", title: cmd, kind: "execute", rawInput: { command: cmd } },
            options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }],
          },
        });
        await new Promise((resolve) => { permissionWaiter = resolve; });
        out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I could not run it." } } } });
        return out({ id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2 } } });
      }
      for (const u of updates) out({ method: u.method, params: { ...u.params, sessionId } });
      out({ id: m.id, result: byOrder["session/prompt"].result });
    })();
    return;
  }
  if (m.method === "session/set_model" && args.includes("--echo-model")) {
    out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `model=${m.params.modelId}` } } } });
    return out({ id: m.id, result: {} });
  }
  const r = byOrder[m.method];
  if (m.method === "session/new") out({ id: m.id, result: { ...r.result, sessionId } });
  else if (m.method === "session/load") out({ id: m.id, result: {} });
  else out({ id: m.id, result: r ? r.result : {} });
});
