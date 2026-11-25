import { describe, expect, it } from "vitest";
import { codexHome, expandHome, workerHomeEnv } from "./homes.ts";

describe("worker homes", () => {
  it("maps each provider's folder to its variable, expanding ~/", () => {
    const s = { worker_homes: { "claude-code": "~/.claude-work", codex: "/Users/x/codex-b", antigravity: "/ignored" } };
    expect(workerHomeEnv(s, "claude-code", "/Users/x")).toEqual({ CLAUDE_CONFIG_DIR: "/Users/x/.claude-work" });
    expect(workerHomeEnv(s, "codex", "/Users/x")).toEqual({ CODEX_HOME: "/Users/x/codex-b" });
    expect(workerHomeEnv(s, "antigravity", "/Users/x")).toEqual({});
    expect(workerHomeEnv(undefined, "codex")).toEqual({});
    expect(codexHome(undefined, "/Users/x")).toBe("/Users/x/.codex");
    expect(codexHome(s, "/Users/x")).toBe("/Users/x/codex-b");
    expect(expandHome("~", "/h")).toBe("/h");
  });
});
