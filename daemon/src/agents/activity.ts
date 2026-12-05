// Maps agent tool calls to short, human-readable activity lines (spec section 2).

import { isAbsolute, relative } from "node:path";

const OASIS_TOOLS = new Set(["reply", "ask", "search_mail"]);
const COMMAND_MAX = 80;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

/** Path relative to `cwd` when inside it, else `~` when inside `home`, otherwise the original path. */
export function relPath(p: string, cwd?: string, home?: string): string {
  if (!isAbsolute(p)) return p;
  if (cwd) {
    const rel = relative(cwd, p);
    if (!rel) return ".";
    if (!rel.startsWith("..") && !isAbsolute(rel)) return rel;
  }
  if (home) {
    const rel = relative(home, p);
    if (!rel) return "~";
    if (!rel.startsWith("..") && !isAbsolute(rel)) return `~/${rel}`;
  }
  return p;
}

/** First non-empty line, capped at `max` characters without ellipsis. */
export function firstLineTrim(s: string, max = COMMAND_MAX): string {
  const line = s.split("\n")[0]?.trim() ?? "";
  return line.length > max ? line.slice(0, max) : line;
}

/** Formats an Antigravity `step_update` tool step, or undefined for Oasis MCP and bookkeeping tools. */
export function agyToolActivity(
  toolName: string,
  params: Record<string, unknown> | undefined,
  cwd?: string,
  home?: string,
): string | undefined {
  if (toolName === "update_steps" || toolName === "manage_task") return undefined;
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
      return path ? `Reading ${relPath(path, cwd, home)}` : `Using ${toolName}`;
    case "edit_file":
    case "write_file":
    case "replace_file_content":
    case "multi_replace_file_content":
    case "write_to_file":
      return path ? `Editing ${relPath(path, cwd, home)}` : `Using ${toolName}`;
    case "run_command":
      return cmd ? `Running ${firstLineTrim(cmd)}` : `Using ${toolName}`;
    case "grep_search":
    case "find_by_name":
    case "search_web":
      return query ? `Searching for ${firstLineTrim(query)}` : `Using ${toolName}`;
    case "list_dir": {
      const dir = str(params?.DirectoryPath) ?? path;
      return dir ? `Listing ${relPath(dir, cwd, home)}` : `Using ${toolName}`;
    }
    default:
      return `Using ${toolName}`;
  }
}

/** Formats a Claude `tool_use` block, or undefined for Oasis MCP and bookkeeping tools. */
export function claudeToolActivity(
  name: string,
  input: Record<string, unknown> | undefined,
  cwd?: string,
  home?: string,
): string | undefined {
  if (name === "TodoWrite") return undefined;
  const mcp = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.exec(name);
  if (mcp && (mcp[1]!.startsWith("oasis") || OASIS_TOOLS.has(mcp[2]!))) return undefined;
  if (OASIS_TOOLS.has(name)) return undefined;

  const filePath = str(input?.file_path) ?? str(input?.notebook_path);
  const cmd = str(input?.command);
  const pattern = str(input?.pattern) ?? str(input?.query);
  switch (name) {
    case "Read":
      return filePath ? `Reading ${relPath(filePath, cwd, home)}` : `Using ${name}`;
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return filePath ? `Editing ${relPath(filePath, cwd, home)}` : `Using ${name}`;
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
