import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentEvent, Turn } from "./adapter.ts";
import { claudeAdapter, CLAUDE_ALLOWED_TOOLS } from "./claude.ts";

const events = (name: string): AgentEvent[] =>
  readFileSync(new URL(`./fixtures/${name}.ndjson`, import.meta.url), "utf8").split("\n").flatMap((l) => claudeAdapter.parse(l));

const turn: Turn = {
  bin: "/bin/claude", prompt: "-start with a dash", rules: "the rules", cwd: "/w", runId: "r1", outDir: "/o", mcpConfigPath: "/c/mcp.json",
  mcp: { command: "node", args: ["main.js", "mcp-mail"], env: {} },
};

describe("claude parser on recorded fixtures", () => {
  it("plain answer: session id, then the result", () => {
    const e = events("claude-plain");
    expect(e[0]).toMatchObject({ kind: "session_id" });
    expect(e.at(-1)).toEqual({ kind: "result", text: "pong", is_error: false });
    expect(e.filter((x) => x.kind === "denial")).toEqual([]);
  });

  it("resume keeps the same session id", () => {
    const a = events("claude-plain")[0] as { id: string };
    const b = events("claude-resume")[0] as { id: string };
    expect(b.id).toBe(a.id);
  });

  it("a bad resume id gives an error result and never a session id from init", () => {
    const e = events("claude-bad-resume");
    expect(e.map((x) => x.kind)).toEqual(["result"]);
    expect(e[0]).toMatchObject({ kind: "result", is_error: true });
    expect((e[0] as { text: string }).text).toMatch(/No conversation found/);
  });

  it("MCP reply and ask runs end with a result after the tool call", () => {
    for (const f of ["claude-mcp-reply", "claude-ask", "claude-resume-after-ask"]) {
      const e = events(f);
      expect(e[0]!.kind, f).toBe("session_id");
      expect(e.at(-1), f).toMatchObject({ kind: "result", is_error: false });
    }
    expect((events("claude-ask")[0] as { id: string }).id).toBe((events("claude-resume-after-ask")[0] as { id: string }).id);
  });

  it("denied tools come from permission_denials", () => {
    expect(events("claude-denial").filter((x) => x.kind === "denial")).toEqual([
      { kind: "denial", tool: "Bash" },
      { kind: "denial", tool: "Edit" },
    ]);
  });

  it("ignores lines that are not JSON", () => {
    expect(claudeAdapter.parse("warning: something")).toEqual([]);
    expect(claudeAdapter.parse("")).toEqual([]);
    expect(claudeAdapter.parse("[1,2]")).toEqual([]);
  });

  it("flags a rejected rate limit and a limit error", () => {
    expect(claudeAdapter.parse(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }))).toEqual([{ kind: "limit", message: "rejected" }]);
    expect(claudeAdapter.parse(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }))).toEqual([]);
    const e = claudeAdapter.parse(JSON.stringify({ type: "result", is_error: true, result: "Claude AI usage limit reached", permission_denials: [] }));
    expect(e.map((x) => x.kind)).toEqual(["limit", "result"]);
  });

  it("maps tool_use blocks to activity, relativizes paths, and ignores Oasis MCP and bookkeeping tools", () => {
    const acts = (name: string, cwd = "/home/user/Scratch/oasis-e2e") =>
      readFileSync(new URL(`./fixtures/${name}.ndjson`, import.meta.url), "utf8")
        .split("\n")
        .flatMap((l) => claudeAdapter.parse(l, cwd, "/home/user"))
        .filter((e) => e.kind === "activity")
        .map((e) => (e as { text: string }).text);
    expect(acts("claude-mcp-reply")).toEqual([
      "Running cat /home/user/Scratch/oasis-e2e/README.md",
      "Using ToolSearch",
    ]);
    expect(acts("claude-ask")).toEqual(["Using ToolSearch"]);

    const block = (name: string, input: Record<string, unknown>) =>
      claudeAdapter.parse(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } }), "/Users/me/repo", "/Users/me");
    expect(block("Read", { file_path: "/Users/me/repo/README.md" })).toEqual([{ kind: "activity", text: "Reading README.md" }]);
    expect(block("Read", { file_path: "/Users/me/other/README.md" })).toEqual([{ kind: "activity", text: "Reading ~/other/README.md" }]);
    expect(block("Edit", { file_path: "/Users/me/repo/src/github/handoff.ts" })).toEqual([{ kind: "activity", text: "Editing src/github/handoff.ts" }]);
    expect(block("Grep", { pattern: "ignoredClash" })).toEqual([{ kind: "activity", text: "Searching for ignoredClash" }]);
    expect(block("Bash", { command: `${"x".repeat(90)}\nline2` })).toEqual([{ kind: "activity", text: `Running ${"x".repeat(80)}` }]);
    expect(block("mcp__oasis__reply", { markdown: "hi" })).toEqual([]);
    expect(block("mcp__oasis-dev__ask", { markdown: "hi?" })).toEqual([]);
    expect(block("TodoWrite", { todos: [] })).toEqual([]);
    expect(block("WebFetch", { url: "https://example.com" })).toEqual([{ kind: "activity", text: "Using WebFetch" }]);
  });
});

describe("claude argv", () => {
  it("is print mode with stream-json, the MCP config, only the three tools and the rules; the prompt is last, after `--`", () => {
    const inv = claudeAdapter.argv(turn);
    expect(inv.file).toBe("/bin/claude");
    expect(inv.args.slice(0, 4)).toEqual(["-p", "--output-format", "stream-json", "--verbose"]);
    expect(inv.args).toContain("--mcp-config");
    expect(inv.args[inv.args.indexOf("--mcp-config") + 1]).toBe("/c/mcp.json");
    expect(inv.args[inv.args.indexOf("--allowedTools") + 1]).toBe([...CLAUDE_ALLOWED_TOOLS, `Edit(/${turn.outDir}/**)`].join(","));
    expect(inv.args[inv.args.indexOf("--add-dir") + 1]).toBe(turn.outDir);
    expect(CLAUDE_ALLOWED_TOOLS).toEqual(["mcp__oasis__reply", "mcp__oasis__ask", "mcp__oasis__search_mail"]);
    expect(inv.args[inv.args.indexOf("--append-system-prompt") + 1]).toBe("the rules");
    expect(inv.args.slice(-2)).toEqual(["--", "-start with a dash"]);
    expect(inv.args).not.toContain("--resume");
    expect(inv.stdin).toBe("ignore");
  });

  it("resumes by session id", () => {
    const inv = claudeAdapter.argv({ ...turn, session: "abc" });
    expect(inv.args[inv.args.indexOf("--resume") + 1]).toBe("abc");
  });

  it("never carries the token", () => {
    const inv = claudeAdapter.argv({ ...turn, mcp: { ...turn.mcp, env: { OASIS_TOKEN: "secret-token" } } });
    expect(JSON.stringify(inv)).not.toContain("secret-token");
  });

  it("passes --add-dir for attachmentsDir only when present", () => {
    const baseDirs = claudeAdapter.argv(turn).args.flatMap((a, i, arr) => (a === "--add-dir" ? [arr[i + 1]] : []));
    expect(baseDirs).toEqual(["/o"]);
    const withAtt = claudeAdapter.argv({ ...turn, attachmentsDir: "/r/attachments" }).args.flatMap((a, i, arr) => (a === "--add-dir" ? [arr[i + 1]] : []));
    expect(withAtt).toEqual(["/o", "/r/attachments"]);
  });
});
