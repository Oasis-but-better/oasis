// Claude Code in print mode: `claude -p --output-format stream-json --verbose`.

import { MCP_SERVER_NAME, MCP_TOOLS } from "../mcp/server.ts";
import { claudeToolActivity } from "./activity.ts";
import { parseJson, type Adapter, type AgentEvent } from "./adapter.ts";

export const CLAUDE_ALLOWED_TOOLS = MCP_TOOLS.map((t) => `mcp__${MCP_SERVER_NAME}__${t}`);

/** The file the run's MCP config goes to: `{ mcpServers: { oasis: { command, args, env } } }`. */
export const claudeMcpConfig = (mcp: { command: string; args: string[]; env: Record<string, string> }) => ({
  mcpServers: { [MCP_SERVER_NAME]: { type: "stdio", command: mcp.command, args: mcp.args, env: mcp.env } },
});

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const claudeAdapter: Adapter = {
  name: "claude-code",
  label: "Claude",

  argv(t) {
    return {
      file: t.bin,
      args: [
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--mcp-config", t.mcpConfigPath,
        // The run's out folder is the one place outside the workspace it may write: pages and images to attach.
        "--add-dir", t.outDir,
        ...(t.attachmentsDir ? ["--add-dir", t.attachmentsDir] : []),
        "--allowedTools", [...CLAUDE_ALLOWED_TOOLS, `Edit(/${t.outDir}/**)`].join(","),
        "--append-system-prompt", t.rules,
        ...(t.session ? ["--resume", t.session] : []),
        // `--` ends the variadic options, so the prompt is never taken as a tool name.
        "--",
        t.prompt,
      ],
      env: {},
      stdin: "ignore",
    };
  },

  parse(line, cwd, home) {
    const o = parseJson(line);
    if (!o) return [];
    const out: AgentEvent[] = [];
    if (o.type === "system" && o.subtype === "init" && str(o.session_id)) out.push({ kind: "session_id", id: o.session_id as string });
    if (o.type === "assistant") {
      const content = (o.message as { content?: unknown } | undefined)?.content;
      if (Array.isArray(content)) {
        for (const block of content as { type?: unknown; name?: unknown; input?: Record<string, unknown> }[]) {
          if (block?.type === "tool_use" && typeof block.name === "string") {
            const text = claudeToolActivity(block.name, block.input, cwd, home);
            if (text) out.push({ kind: "activity", text });
          }
        }
      }
    }
    if (o.type === "rate_limit_event") {
      const info = o.rate_limit_info as { status?: unknown } | undefined;
      if (info && info.status !== "allowed" && info.status !== "allowed_warning") out.push({ kind: "limit", message: str(info.status) ?? "rate limited" });
    }
    if (o.type === "result") {
      const denials = Array.isArray(o.permission_denials) ? (o.permission_denials as { tool_name?: unknown }[]) : [];
      for (const d of denials) if (str(d.tool_name)) out.push({ kind: "denial", tool: d.tool_name as string });
      const isError = o.is_error === true;
      // An error result has no `result` text; the reason is in `errors`.
      const errors = Array.isArray(o.errors) ? (o.errors as unknown[]).filter((x): x is string => typeof x === "string") : [];
      const text = str(o.result) || errors.join("; ");
      if (isError && (o.api_error_status === 429 || /usage limit|rate limit|limit reached/i.test(text))) out.push({ kind: "limit", message: text });
      out.push({ kind: "result", text, is_error: isError });
    }
    return out;
  },

  resumeCommand: (session, cwd) => `cd ${JSON.stringify(cwd)} && claude --resume ${session}`,
};
