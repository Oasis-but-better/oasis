// `oasis mcp-mail`: the MCP server an agent talks to over stdio. It has three tools (reply, ask, search_mail) and
// forwards each to the daemon as an `agent.*` command over a WebSocket, with the run's token. The agent never sees the token.

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebSocket } from "ws";
import { z } from "zod";

export const MCP_SERVER_NAME = "oasis";
/** Tool names as the agent addresses them (Claude: `mcp__oasis__reply`). */
export const MCP_TOOLS = ["reply", "ask", "search_mail"] as const;

export const SENT_TEXT = "Sent. Your job is done; end now.";
export const ASKED_TEXT = "Asked. End your turn now; the answer resumes this session.";

/** Sends one agent command and returns the ack's result, or throws with the daemon's error. */
export type DaemonCall = (cmd: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

export function daemonCaller(opts: { url: string; token: string; timeoutMs?: number }): DaemonCall {
  return (cmd, args) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(opts.url);
      const id = randomUUID();
      let settled = false;
      const finish = (err: Error | null, result?: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* already closed */ }
        if (err) reject(err);
        else resolve(result ?? {});
      };
      const timer = setTimeout(() => finish(new Error("the daemon did not answer")), opts.timeoutMs ?? 60_000);
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "hello", token: opts.token, app_version: "mcp-mail" }));
        ws.send(JSON.stringify({ type: "command", id, cmd, args }));
      });
      ws.on("message", (data) => {
        let f: { type?: string; id?: string; ok?: boolean; error?: string; code?: string; message?: string; result?: Record<string, unknown> };
        try { f = JSON.parse(data.toString()) as typeof f; } catch { return; }
        if (f.type === "ack" && f.id === id) finish(f.ok ? null : new Error(f.error ?? "the command failed"), f.result);
        if (f.type === "error") finish(new Error(f.code === "unpaired" ? "this run's token is not valid (revoked or expired)" : (f.message ?? f.code ?? "error")));
      });
      ws.on("error", (e) => finish(new Error(`cannot reach the daemon: ${e.message}`)));
      ws.on("close", () => finish(new Error("the daemon closed the connection")));
    });
}

type ToolReply = { content: { type: "text"; text: string }[]; isError?: boolean };
const text = (t: string, isError = false): ToolReply => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });

async function guarded(fn: () => Promise<ToolReply>): Promise<ToolReply> {
  try {
    return await fn();
  } catch (e) {
    return text(e instanceof Error ? e.message : String(e), true);
  }
}

export function createMailServer(call: DaemonCall): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: "1.0.0" });
  const files = z.array(z.string()).max(10).optional().describe("Absolute paths of files to attach (images, logs). Inside the workspace or $OASIS_OUT_DIR.");

  server.registerTool(
    "reply",
    {
      description: "Send the owner your final answer for this job, as Markdown. Call it once, when the job is done. Reference attached images in the text with ![alt](path).",
      inputSchema: { markdown: z.string().min(1), attachments: files, pr_url: z.string().optional().describe("URL of the pull request, if you opened one") },
    },
    ({ markdown, attachments, pr_url }) =>
      guarded(async () => {
        await call("agent.reply", { markdown, ...(attachments ? { attachments } : {}), ...(pr_url ? { pr_url } : {}) });
        return text(SENT_TEXT);
      }),
  );

  server.registerTool(
    "ask",
    {
      description: "Ask the owner a question when you cannot go on without an answer. Then end your turn: the answer resumes this session.",
      inputSchema: { markdown: z.string().min(1), attachments: files },
    },
    ({ markdown, attachments }) =>
      guarded(async () => {
        await call("agent.ask", { markdown, ...(attachments ? { attachments } : {}) });
        return text(ASKED_TEXT);
      }),
  );

  server.registerTool(
    "search_mail",
    {
      description: "Search earlier threads of this workspace's inbox (messages and titles).",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(50).optional() },
    },
    ({ query, limit }) =>
      guarded(async () => {
        const r = await call("agent.search", { query, ...(limit ? { limit } : {}) });
        return text(JSON.stringify(r.hits ?? [], null, 1));
      }),
  );

  return server;
}

/** Runs the server on stdio until stdin closes. Settings come from the environment the daemon wrote into the run's config. */
export async function runMcpMail(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let { OASIS_URL: url, OASIS_TOKEN: token } = env;
  // Antigravity registers the server once, so a run's values come in a file named by OASIS_RUN_CONFIG (0600).
  if ((!url || !token) && env.OASIS_RUN_CONFIG) {
    try {
      const cfg = JSON.parse(readFileSync(env.OASIS_RUN_CONFIG, "utf8")) as { mcpServers?: Record<string, { env?: Record<string, string> }> };
      const e = cfg.mcpServers?.[MCP_SERVER_NAME]?.env;
      url = e?.OASIS_URL;
      token = e?.OASIS_TOKEN;
    } catch { /* reported below */ }
  }
  if (!url || !token) {
    process.stderr.write("oasis mcp-mail: OASIS_URL and OASIS_TOKEN are required (the daemon sets them for each run)\n");
    return 1;
  }
  const server = createMailServer(daemonCaller({ url, token }));
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await new Promise<void>((resolve) => {
    process.stdin.once("end", resolve);
    process.stdin.once("close", resolve);
  });
  await server.close().catch(() => undefined);
  return 0;
}
