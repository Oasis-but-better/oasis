// Antigravity in print mode: `agy --output-format stream-json --model <id> -p=<prompt>`, resume with `--conversation <id>` (spike D0).
// `-p` takes its prompt attached with `=`: a detached prompt that starts with `-` is read as a flag.
// MCP: `--settings` does not accept servers, so `oasis` is registered once with `agy mcp add` (see `ensureAgyMcp`).
// The per-run values (config path, token) reach the server through the environment of the agy process, which the server inherits.
// A tool needs an allow rule in print mode, so each run passes one per tool through `--settings`.

import type { Runner } from "../cli/runner.ts";
import { MCP_TOOLS } from "../mcp/server.ts";
import { agyToolActivity } from "./activity.ts";
import { parseJson, type Adapter, type AgentEvent, type McpLaunch } from "./adapter.ts";

/**
 * The model each run asks for. `agy models` lists what the account may use; on the owner's account that is
 * Gemini 4 Hydrogen at low, medium, high and xhigh effort (the effort is part of the id). Medium is the default.
 */
export const AGY_DEFAULT_MODEL = "gemini-4-hydrogen-medium";

export function agyAdapter(opts: { mcpName?: string; run?: Runner; model?: string } = {}): Adapter {
  const mcpName = opts.mcpName ?? "oasis";
  const model = opts.model ?? AGY_DEFAULT_MODEL;
  let registered: string | undefined;
  return {
    name: "antigravity",
    label: "Antigravity",

    async prepare(t) {
      if (!opts.run) return;
      const key = `${t.bin}\n${t.mcp.command}\n${t.mcp.args.join(" ")}`;
      if (registered === key) return;
      await ensureAgyMcp(opts.run, t.bin, mcpName, t.mcp);
      registered = key;
    },

    argv(t) {
      const settings = JSON.stringify({ permissions: { allow: MCP_TOOLS.map((tool) => `mcp(${mcpName}/${tool})`) } });
      // A fresh conversation gets the rules in front of the prompt. A resumed one has them already.
      const prompt = t.session ? t.prompt : `${t.rules}\nUse the \`${MCP_TOOLS[0]}\` and \`${MCP_TOOLS[1]}\` tools of the MCP server "${mcpName}".\n\n${t.prompt}`;
      return {
        file: t.bin,
        // `--add-dir` lets the run write its attachments (pages, images) to its out folder, outside the workspace.
        args: [
          "--output-format", "stream-json", "--model", model, "--settings", settings,
          "--add-dir", t.outDir,
          ...(t.attachmentsDir ? ["--add-dir", t.attachmentsDir] : []),
          ...(t.session ? ["--conversation", t.session] : []),
          `-p=${prompt}`,
        ],
        env: { OASIS_RUN_CONFIG: t.mcpConfigPath },
        stdin: "ignore",
      };
    },

    parse(line, cwd, home) {
      const o = parseJson(line);
      if (!o) return [];
      const out: AgentEvent[] = [];
      if (o.event === "init") {
        const id = (o.init as { conversation_id?: unknown } | undefined)?.conversation_id ?? o.conversation_id;
        if (typeof id === "string") out.push({ kind: "session_id", id });
      }
      if (o.event === "step_update") {
        // A resumed conversation prints no init line: the id is on every step.
        const step = o.step_update as {
          conversation_id?: unknown;
          step_type?: unknown;
          state?: unknown;
          tool_name?: unknown;
          tool_info?: { name?: unknown; parameters?: Record<string, unknown> };
        } | undefined;
        if (typeof step?.conversation_id === "string") out.push({ kind: "session_id", id: step.conversation_id });
        if (step?.step_type === "tool" && step.state === "ACTIVE") {
          const toolName = typeof step.tool_name === "string" ? step.tool_name : typeof step.tool_info?.name === "string" ? step.tool_info.name : undefined;
          if (toolName) {
            const text = agyToolActivity(toolName, step.tool_info?.parameters, cwd, home);
            if (text) out.push({ kind: "activity", text });
          }
        }
      }
      if (o.event === "result") {
        const r = (o.result ?? {}) as { conversation_id?: unknown; status?: unknown; response?: unknown; error?: unknown; denied_actions?: unknown };
        if (typeof r.conversation_id === "string") out.push({ kind: "session_id", id: r.conversation_id });
        const denied = Array.isArray(r.denied_actions) ? (r.denied_actions as { action?: unknown; display_name?: unknown }[]) : [];
        for (const d of denied) {
          const name = typeof d.display_name === "string" ? d.display_name : typeof d.action === "string" ? d.action : undefined;
          if (name) out.push({ kind: "denial", tool: name });
        }
        const ok = r.status === "SUCCESS";
        const text = typeof r.response === "string" && ok ? r.response : typeof r.error === "string" ? r.error : "";
        if (!ok && /quota|usage limit|rate limit|exhausted/i.test(text)) out.push({ kind: "limit", message: text });
        out.push({ kind: "result", text, is_error: !ok });
      }
      return out;
    },

    resumeCommand: (session, cwd) => `cd ${JSON.stringify(cwd)} && agy --conversation ${session}`,
  };
}

/** What `agy mcp add` needs, so `oasis mcp-mail` runs as the registered server. */
export function agyRegistrationArgs(mcpName: string, mcp: Pick<McpLaunch, "command" | "args">): string[] {
  return ["mcp", "add", mcpName, mcp.command, "--", ...mcp.args];
}

/**
 * Registers the MCP server with agy when it is missing or points at another command. Idempotent and cached by the caller.
 * It changes the user's agy config (a single named entry), so the dev daemon uses its own name (`oasis-dev`).
 */
export async function ensureAgyMcp(run: Runner, bin: string, mcpName: string, mcp: Pick<McpLaunch, "command" | "args">): Promise<void> {
  const list = await run.run(bin, ["mcp", "list"], { timeoutMs: 20_000 });
  const line = list.stdout.split("\n").find((l) => l.trim().startsWith(`${mcpName} `));
  if (line && line.includes(mcp.args[mcp.args.length - 2] ?? "") && line.includes(mcp.command)) return;
  if (line) await run.run(bin, ["mcp", "remove", mcpName], { timeoutMs: 20_000 });
  const add = await run.run(bin, agyRegistrationArgs(mcpName, mcp), { timeoutMs: 20_000 });
  if (add.code !== 0) throw new Error(`could not register the MCP server with agy: ${(add.stderr || add.stdout).trim().slice(0, 200)}`);
}
