// Maps agent tool calls to short, human-readable activity lines (spec section 2).

import { isAbsolute, relative } from "node:path";

const OASIS_TOOLS = new Set(["reply", "ask", "search_mail"]);
const COMMAND_MAX = 80;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/** Path relative to `cwd` when inside it; otherwise the original path. */
export function relPath(p: string, cwd?: string): string {
  if (!cwd || !isAbsolute(p)) return p;
  const rel = relative(cwd, p);
  if (!rel) return ".";
  if (rel.startsWith("..") || isAbsolute(rel)) return p;
  return rel;
}

/** First non-empty line, capped at `max` characters without ellipsis. */
export function firstLineTrim(s: string, max = COMMAND_MAX): string {
  const line = s.split("\n")[0]?.trim() ?? "";
  return line.length > max ? line.slice(0, max) : line;
}

/** Formats an Antigravity `step_update` tool step, or undefined for Oasis MCP tools. */
export function agyToolActivity(
  toolName: string,
  params: Record<string, unknown> | undefined,
  cwd?: string,
): string | undefined {
  if (toolName === "call_mcp_tool") {
    const server = str(params?.ServerName);
    const tool = str(params?.ToolName);
    if ((server && server.startsWith("oasis")) || (tool && OASIS_TOOLS.has(tool))) return undefined;
    return `Using ${tool ?? toolName}`;
  }
  const path = str(params?.Path) ?? str(params?.TargetFile) ?? str(params?.AbsolutePath);
  const cmd = str(params?.CommandLine);
  const query = str(params?.Query);
  switch (toolName) {
    case "read_file":
    case "view_file":
      return path ? `Reading ${relPath(path, cwd)}` : `Using ${toolName}`;
    case "edit_file":
    case "write_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "write_to_file":
      return path ? `Editing ${relPath(path, cwd)}` : `Using ${toolName}`;
    case "run_command":
      return cmd ? `Running ${firstLineTrim(cmd)}` : `Using ${toolName}`;
    case "grep_search":
    case "find_by_name":
    case "search_web":
      return query ? `Searching for ${firstLineTrim(query)}` : `Using ${toolName}`;
    case "list_dir": {
      const dir = str(params?.DirectoryPath) ?? path;
      return dir ? `Listing ${relPath(dir, cwd)}` : `Using ${toolName}`;
    }
    default:
      return `Using ${toolName}`;
  }
}

/** Formats a Claude `tool_use` block, or undefined for Oasis MCP tools. */
export function claudeToolActivity(
  name: string,
  input: Record<string, unknown> | undefined,
  cwd?: string,
): string | undefined {
  const mcp = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.exec(name);
  if (mcp && (mcp[1]!.startsWith("oasis") || OASIS_TOOLS.has(mcp[2]!))) return undefined;
  if (OASIS_TOOLS.has(name)) return undefined;

  const filePath = str(input?.file_path) ?? str(input?.notebook_path);
  const cmd = str(input?.command);
  const pattern = str(input?.pattern) ?? str(input?.query);
  switch (name) {
    case "Read":
      return filePath ? `Reading ${relPath(filePath, cwd)}` : `Using ${name}`;
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return filePath ? `Editing ${relPath(filePath, cwd)}` : `Using ${name}`;
    case "Bash":
      return cmd ? `Running ${firstLineTrim(cmd)}` : `Using ${name}`;
    case "Grep":
    case "Glob":
    case "WebSearch":
      return pattern ? `Searching for ${firstLineTrim(pattern)}` : `Using ${name}`;
    default:
      return `Using ${name}`;
  }
}
