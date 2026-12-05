import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Runner } from "../cli/runner.ts";
import type { AgentEvent, Turn } from "./adapter.ts";
import { agyAdapter, ensureAgyMcp } from "./agy.ts";

const agy = agyAdapter();
const events = (name: string): AgentEvent[] =>
  readFileSync(new URL(`./fixtures/${name}.ndjson`, import.meta.url), "utf8").split("\n").flatMap((l) => agy.parse(l));
const ids = (e: AgentEvent[]) => [...new Set(e.filter((x) => x.kind === "session_id").map((x) => (x as { id: string }).id))];

const turn: Turn = {
  bin: "/bin/agy", prompt: "do it", rules: "the rules", cwd: "/w", runId: "r1", outDir: "/o", mcpConfigPath: "/c/mcp.json",
  mcp: { command: "node", args: ["main.js", "mcp-mail"], env: {} },
};

describe("agy parser on recorded fixtures", () => {
  it("plain answer: conversation id from init, result text", () => {
    const e = events("agy-plain");
    expect(ids(e)).toHaveLength(1);
    expect(e.at(-1)).toEqual({ kind: "result", text: "pong\n", is_error: false });
  });

  it("a resumed conversation prints no init line: the id comes from the steps and the result", () => {
    const first = ids(events("agy-plain"))[0];
    const e = events("agy-resume");
    expect(ids(e)).toEqual([first]);
    expect(e.at(-1)).toMatchObject({ kind: "result", is_error: false });
  });

  it("a bad conversation id is an error result", () => {
    const e = events("agy-bad-resume");
    expect(e.at(-1)).toMatchObject({ kind: "result", is_error: true });
    expect((e.at(-1) as { text: string }).text).toMatch(/not found/);
  });

  it("a denied tool is named, and the empty response is no reply", () => {
    const e = events("agy-mcp-denied");
    expect(e.filter((x) => x.kind === "denial")).toEqual([{ kind: "denial", tool: "McpTool" }]);
    expect(e.at(-1)).toEqual({ kind: "result", text: "", is_error: false });
  });

  it("an MCP tool error is passed on in the final text", () => {
    expect((events("agy-mcp-tool-error").at(-1) as { text: string }).text).toMatch(/cannot reach the daemon/);
  });

  it("an MCP reply run ends with a result", () => {
    expect(events("agy-mcp-reply").at(-1)).toMatchObject({ kind: "result", is_error: false });
  });

  it("flags a quota error as a limit", () => {
    const line = JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "quota exhausted" } });
    expect(agy.parse(line).map((x) => x.kind)).toEqual(["limit", "result"]);
  });

  it("ignores lines that are not JSON", () => {
    expect(agy.parse("jetski: warning")).toEqual([]);
  });

  it("maps tool steps to activity, relativizes paths, and ignores Oasis MCP and bookkeeping tools", () => {
    const acts = readFileSync(new URL("./fixtures/agy-mcp-reply.ndjson", import.meta.url), "utf8")
      .split("\n")
      .flatMap((l) => agy.parse(l, "/home/user/Scratch/oasis-e2e", "/home/user"))
      .filter((e) => e.kind === "activity")
      .map((e) => (e as { text: string }).text);
    expect(acts).toEqual([
      "Reading README.md",
      "Reading ~/.gemini/antigravity-cli/mcp/oasis-dev/reply.json",
    ]);
    const tool = (tool_name: string, parameters: Record<string, unknown>, state = "ACTIVE") =>
      agy.parse(JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state, tool_name, tool_info: { name: tool_name, parameters } } }), "/Users/me/repo", "/Users/me");
    expect(tool("edit_file", { Path: "/Users/me/repo/src/a.ts" })).toEqual([{ kind: "activity", text: "Editing src/a.ts" }]);
    expect(tool("read_file", { Path: "/Users/me/other/b.ts" })).toEqual([{ kind: "activity", text: "Reading ~/other/b.ts" }]);
    expect(tool("run_command", { CommandLine: "npx vitest run\necho done" })).toEqual([{ kind: "activity", text: "Running npx vitest run" }]);
    expect(tool("grep_search", { Query: "ignoredClash" })).toEqual([{ kind: "activity", text: "Searching for ignoredClash" }]);
    expect(tool("custom_tool", {})).toEqual([{ kind: "activity", text: "Using custom_tool" }]);
    expect(tool("update_steps", { steps: [] })).toEqual([]);
    expect(tool("manage_task", { Action: "list" })).toEqual([]);
    expect(tool("read_file", { Path: "/Users/me/repo/src/a.ts" }, "DONE")).toEqual([]);
  });
});

describe("agy argv", () => {
  it("attaches the prompt to -p, passes the allow rules and the run config path, and puts the rules in front of a fresh prompt", () => {
    const inv = agy.argv(turn);
    expect(inv.file).toBe("/bin/agy");
    expect(inv.args.slice(0, 4)).toEqual(["--output-format", "stream-json", "--model", "gemini-4-hydrogen-medium"]);
    const settings = JSON.parse(inv.args[inv.args.indexOf("--settings") + 1]!) as { permissions: { allow: string[] } };
    expect(settings.permissions.allow).toEqual(["mcp(oasis/reply)", "mcp(oasis/ask)", "mcp(oasis/search_mail)"]);
    const p = inv.args.find((a) => a.startsWith("-p="))!;
    expect(p.startsWith("-p=the rules")).toBe(true);
    expect(p.endsWith("do it")).toBe(true);
    expect(inv.args).not.toContain("--conversation");
    expect(inv.args[inv.args.indexOf("--add-dir") + 1]).toBe(turn.outDir);
    expect(inv.env).toEqual({ OASIS_RUN_CONFIG: "/c/mcp.json" });
  });

  it("resumes by conversation id and leaves the rules out", () => {
    const inv = agy.argv({ ...turn, session: "conv-1" });
    expect(inv.args[inv.args.indexOf("--conversation") + 1]).toBe("conv-1");
    expect(inv.args.find((a) => a.startsWith("-p="))).toBe("-p=do it");
  });

  it("asks for another model when one is given", () => {
    const inv = agyAdapter({ model: "gemini-4-hydrogen-low" }).argv(turn);
    expect(inv.args[inv.args.indexOf("--model") + 1]).toBe("gemini-4-hydrogen-low");
  });

  it("the dev adapter uses its own MCP name", () => {
    const inv = agyAdapter({ mcpName: "oasis-dev" }).argv(turn);
    expect(inv.args[inv.args.indexOf("--settings") + 1]).toContain("mcp(oasis-dev/reply)");
  });

  it("passes --add-dir for attachmentsDir only when present", () => {
    const baseDirs = agy.argv(turn).args.flatMap((a, i, arr) => (a === "--add-dir" ? [arr[i + 1]] : []));
    expect(baseDirs).toEqual(["/o"]);
    const withAtt = agy.argv({ ...turn, attachmentsDir: "/r/attachments" }).args.flatMap((a, i, arr) => (a === "--add-dir" ? [arr[i + 1]] : []));
    expect(withAtt).toEqual(["/o", "/r/attachments"]);
  });
});

describe("ensureAgyMcp", () => {
  const mcp = { command: "/n/node", args: ["--import", "x", "/m/main.js", "mcp-mail"] };
  const fake = (listOut: string, calls: string[][]): Runner => ({
    async run(_cmd, args) {
      calls.push([...args]);
      return { code: 0, stdout: args[1] === "list" ? listOut : "", stderr: "" };
    },
  });

  it("adds the server when it is missing", async () => {
    const calls: string[][] = [];
    await ensureAgyMcp(fake("No MCP servers configured.\n", calls), "agy", "oasis", mcp);
    expect(calls.map((c) => c[1])).toEqual(["list", "add"]);
    expect(calls[1]).toEqual(["mcp", "add", "oasis", "/n/node", "--", "--import", "x", "/m/main.js", "mcp-mail"]);
  });

  it("leaves a matching registration alone and replaces one that points elsewhere", async () => {
    const same: string[][] = [];
    await ensureAgyMcp(fake("NAME TYPE STATUS COMMAND/URL\noasis stdio enabled /n/node --import x /m/main.js mcp-mail\n", same), "agy", "oasis", mcp);
    expect(same.map((c) => c[1])).toEqual(["list"]);
    const other: string[][] = [];
    await ensureAgyMcp(fake("oasis stdio enabled /old/node /old/main.js mcp-mail\n", other), "agy", "oasis", mcp);
    expect(other.map((c) => c[1])).toEqual(["list", "remove", "add"]);
  });
});
