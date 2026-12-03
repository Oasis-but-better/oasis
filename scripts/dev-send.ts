// Smoke client for the dev daemon: sends one `inbox.send` with the dev token and prints what arrives.
//   cd daemon && npx tsx ../scripts/dev-send.ts <workspace> [agent] [text]
// Waits until the thread is replied (or fails after 60 s). Never points at the installed daemon (7878).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "../daemon/node_modules/ws/wrapper.mjs";

const [workspace, agent = "claude-code", text = "hello from the dev client"] = process.argv.slice(2);
const url = process.env.OASIS_DEV_URL ?? "ws://127.0.0.1:7879";
if (!workspace || new URL(url).port === "7878") {
  console.error("usage: dev-send.ts <workspace> [agent] [text]   (dev daemon only)");
  process.exit(2);
}
const token = readFileSync(join(homedir(), ".oasis-dev", "dev-token"), "utf8").trim();
const ws = new WebSocket(url);
const id = `smoke-${Date.now()}`;
let thread: string | undefined;
const timer = setTimeout(() => { console.error("timeout"); process.exit(1); }, 60_000);
ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token, app_version: "dev-send" })));
ws.on("message", (d) => {
  const f = JSON.parse(d.toString());
  if (f.type === "snapshot") ws.send(JSON.stringify({ type: "command", id, cmd: "inbox.send", args: { workspace, agent, text } }));
  if (f.type === "ack" && f.id === id) {
    console.log("ack", f.ok, f.error ?? "");
    if (!f.ok) process.exit(1);
    thread = f.result.thread.id;
  }
  if (f.type === "state" && f.entity === "thread" && f.id === thread) console.log("thread", f.value.status);
  if (f.type === "state" && f.entity === "message" && f.value.thread === thread && f.value.sender === "agent") {
    console.log("reply", JSON.stringify({ kind: f.value.kind, attachments: f.value.attachments.map((a: any) => `${a.mime} ${a.width}x${a.height}`), pr_url: f.value.pr_url, body: f.value.body.slice(0, 80) }));
    clearTimeout(timer);
    ws.close();
  }
});
ws.on("close", () => process.exit(0));
