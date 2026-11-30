import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Workspace } from "../contract/index.ts";
import { exec, harness, type Harness } from "../github/testkit.ts";
import type { Runner, RunResult } from "../cli/runner.ts";
import type { AppFs } from "./desktopApps.ts";
import { createOpenAppHandler } from "./openApp.ts";

let h: Harness;
let calls: { cmd: string; args: readonly string[] }[];
let reply: RunResult;
const FOLDER = "/Users/me/Workspaces/my app";
const present = new Set<string>();
const fs: AppFs = { exists: (p) => present.has(p), list: () => [] };
const run: Runner = { run: async (cmd, args) => (calls.push({ cmd, args }), reply) };
const handler = () => createOpenAppHandler({ run, fs, home: "/Users/me" });
const open = (args: unknown) => exec(h, handler() as never, args);

beforeEach(() => {
  h = harness();
  calls = [];
  reply = { code: 0, stdout: "", stderr: "" };
  present.clear();
  present.add(FOLDER);
  const ws: Workspace = { id: "app", name: "App", folder: FOLDER, repos: [], archived: false, managed: true };
  h.store.upsert("workspaces", ws.id, ws, ws.id);
});
afterEach(() => h.close());

describe("workspace.open_app", () => {
  it("opens the app with /usr/bin/open for the workspace's stored folder", async () => {
    present.add("/Applications/Claude.app");
    expect(await open({ workspace: "app", provider: "claude-code" })).toEqual({ opened: true, app: "Claude", with_folder: true });
    expect(calls).toEqual([{ cmd: "/usr/bin/open", args: ["-a", "/Applications/Claude.app", "claude://code/new?folder=%2FUsers%2Fme%2FWorkspaces%2Fmy%20app"] }]);
  });

  it("opens Codex from the ChatGPT app", async () => {
    present.add("/Applications/ChatGPT.app");
    expect(await open({ workspace: "app", provider: "codex" })).toMatchObject({ app: "ChatGPT", with_folder: true });
    expect(calls[0]?.args).toEqual(["-a", "/Applications/ChatGPT.app", "codex://threads/new?path=%2FUsers%2Fme%2FWorkspaces%2Fmy%20app"]);
  });

  it("opens Antigravity with no folder", async () => {
    present.add("/Applications/Antigravity.app");
    expect(await open({ workspace: "app", provider: "antigravity" })).toEqual({ opened: true, app: "Antigravity", with_folder: false });
    expect(calls[0]?.args).toEqual(["/Applications/Antigravity.app"]);
  });

  it("refuses when the app is missing, without running anything", async () => {
    await expect(open({ workspace: "app", provider: "claude-code" })).rejects.toThrow("The Claude app is not installed on this Mac");
    present.add("/Applications/Antigravity IDE.app");
    await expect(open({ workspace: "app", provider: "antigravity" })).rejects.toThrow("Antigravity app is not installed");
    expect(calls).toEqual([]);
  });

  it("refuses an unknown workspace and a missing folder", async () => {
    present.add("/Applications/Claude.app");
    await expect(open({ workspace: "nope", provider: "claude-code" })).rejects.toThrow("unknown workspace: nope");
    present.delete(FOLDER);
    await expect(open({ workspace: "app", provider: "claude-code" })).rejects.toThrow("folder of app is missing");
    expect(calls).toEqual([]);
  });

  it("ignores any path the client adds, and reports an open that fails", async () => {
    present.add("/Applications/Claude.app");
    await open({ workspace: "app", provider: "claude-code", path: "/etc" });
    expect(JSON.stringify(calls)).not.toContain("etc");
    reply = { code: 1, stdout: "", stderr: "boom\n" };
    await expect(open({ workspace: "app", provider: "claude-code" })).rejects.toThrow("could not open Claude: boom");
  });
});
