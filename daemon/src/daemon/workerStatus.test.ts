import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { ACTIVE_PROVIDERS } from "../contract/index.ts";
import type { AppFs } from "./desktopApps.ts";
import { parseAgyModels, probeWorkerClis } from "./workerStatus.ts";

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const runner = (table: Record<string, RunResult>): Runner => ({
  run: async (cmd, args) => table[`${cmd} ${args.join(" ")}`] ?? { code: 127, stdout: "", stderr: "", notFound: true },
});
const now = new Date("2026-11-22T12:00:00Z");
/** No desktop app anywhere: these tests are about the CLIs, whatever is installed on the Mac running them. */
const noApps: AppFs = { exists: () => false, list: () => [] };

describe("probeWorkerClis", () => {
  it("reads versions, sign-in and plans from the CLIs", async () => {
    const s = await probeWorkerClis(runner({
      "claude --version": ok("2.1.302 (Claude Code)\n"),
      "claude auth status": ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" })),
    }), now, undefined, {}, undefined, noApps);
    expect(s[0]).toEqual({ provider: "claude-code", checked_at: now.toISOString(), installed: true, version: "2.1.302", signed_in: true, account: "Claude account", plan: "Pro", models: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "Sonnet" }, { id: "haiku", name: "Haiku" }] });
    expect(s[1]).toMatchObject({ provider: "antigravity", installed: false, signed_in: false });
  });

  it("probes only the vendors it is given: a turned-off CLI is never run", async () => {
    const ran: string[] = [];
    const run: Runner = { run: async (cmd, args) => (ran.push(cmd), { code: 127, stdout: "", stderr: "", notFound: true }) };
    const s = await probeWorkerClis(run, now, undefined, {}, ACTIVE_PROVIDERS, noApps);
    expect(s.map((c) => c.provider)).toEqual(["claude-code", "antigravity"]);
    expect(new Set(ran)).toEqual(new Set(["claude", "agy"]));
  });

  it("marks a signed-out CLI with what to do", async () => {
    const s = await probeWorkerClis(runner({
      "agy --version": ok("1.5.14\n"),
      "agy -p /usage --output-format json": ok(JSON.stringify({ status: "ERROR" })),
    }), now, undefined, {}, undefined, noApps);
    expect(s[1]).toMatchObject({ provider: "antigravity", installed: true, version: "1.5.14", signed_in: false, hint: "Open agy on the Mac and sign in" });
  });
});

describe("per-account config folders", () => {
  it("probes with CLAUDE_CONFIG_DIR and reports the account email and folder", async () => {
    const envs: Record<string, string | undefined> = {};
    const run: Runner = {
      run: async (cmd, args, opts) => {
        const key = `${cmd} ${args.join(" ")}`;
        envs[key] = opts?.env?.CLAUDE_CONFIG_DIR;
        const table: Record<string, RunResult> = {
          "claude --version": ok("2.1.302\n"),
          "claude auth status": ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "alt@example.com" })),
        };
        return table[key] ?? { code: 127, stdout: "", stderr: "", notFound: true };
      },
    };
    const s = await probeWorkerClis(run, now, "/Users/me", { "claude-code": "/tmp/claude-alt" }, undefined, noApps);
    expect(envs["claude auth status"]).toBe("/tmp/claude-alt");
    expect(s[0]).toMatchObject({ email: "alt@example.com", config_dir: "/tmp/claude-alt", plan: "Max" });
  });
});

describe("worker models", () => {
  it("lists agy models from `agy models`, skipping its progress line", async () => {
    const s = await probeWorkerClis(runner({
      "agy --version": ok("1.5.14\n"),
      "agy -p /usage --output-format json": ok(JSON.stringify({ command: { data: { groups: [{ id: "g", buckets: [] }] } } })),
      "agy models": ok("Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n"),
    }), now, undefined, {}, undefined, noApps);
    expect(s[1]?.models).toEqual([{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }, { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" }]);
  });

  it("lists no models when `agy models` prints only its progress line", () => {
    expect(parseAgyModels("Fetching...\n")).toEqual([]);
  });
});

describe("desktop apps", () => {
  const files = (...f: string[]): AppFs => ({
    exists: (p) => f.some((x) => x === p || x.startsWith(`${p}/`)),
    list: (p) => [...new Set(f.filter((x) => x.startsWith(`${p}/`)).map((x) => x.slice(p.length + 1).split("/")[0]!))],
  });
  const HOME = "/Users/me";
  const PLIST = (app: string) => `/usr/bin/plutil -extract CFBundleShortVersionString raw -o - /Applications/${app}.app/Contents/Info.plist`;
  const BUNDLED_CLAUDE = `${HOME}/Library/Application Support/Claude/claude-code/2.1.330/abc/claude.app/Contents/MacOS/claude`;

  it("reports the app, and signs in through the bundled CLI when PATH has none", async () => {
    const fs = files(BUNDLED_CLAUDE, "/Applications/Claude.app/Contents/Info.plist");
    const s = await probeWorkerClis(runner({
      [PLIST("Claude")]: ok("6.28899.6\n"),
      [`${BUNDLED_CLAUDE} --version`]: ok("2.1.330 (Claude Code)\n"),
      [`${BUNDLED_CLAUDE} auth status`]: ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" })),
    }), now, HOME, {}, ["claude-code"], fs);
    expect(s[0]).toMatchObject({ provider: "claude-code", installed: true, version: "2.1.330", signed_in: true, plan: "Max", app: { name: "Claude", version: "6.28899.6" } });
  });

  it("names the bundled CLI by its path in the sign-in hint", async () => {
    const s = await probeWorkerClis(runner({ [`${BUNDLED_CLAUDE} --version`]: ok("2.1.330\n") }), now, HOME, {}, ["claude-code"], files(BUNDLED_CLAUDE));
    expect(s[0]).toMatchObject({ installed: true, signed_in: false, hint: `Run "${BUNDLED_CLAUDE}" auth login on the Mac` });
  });

  it("keeps the CLI on PATH when there is one: the bundled CLI is never run", async () => {
    const ran: string[] = [];
    const run: Runner = { run: async (cmd, args) => (ran.push(cmd), { code: 0, stdout: cmd === "claude" && args[0] === "auth" ? '{"loggedIn":true}' : "2.1.1\n", stderr: "" }) };
    const s = await probeWorkerClis(run, now, HOME, {}, ["claude-code"], files(BUNDLED_CLAUDE));
    expect(s[0]).toMatchObject({ installed: true, version: "2.1.1", signed_in: true });
    expect(ran.every((c) => c === "claude")).toBe(true);
  });

  it("does not call an app with no CLI 'not installed': it says so, and Antigravity still needs agy", async () => {
    const fs = files("/Applications/Antigravity.app/Contents/Info.plist", "/Applications/Claude.app/Contents/Info.plist");
    const s = await probeWorkerClis(runner({ [PLIST("Antigravity")]: ok("2.36.0\n") }), now, HOME, {}, ["claude-code", "antigravity"], fs);
    expect(s[1]).toMatchObject({ provider: "antigravity", installed: false, signed_in: false, app: { name: "Antigravity", version: "2.36.0" }, hint: expect.stringContaining("agy CLI") });
    expect(s[0]).toMatchObject({ installed: false, app: { name: "Claude" }, hint: expect.stringContaining("Claude app is installed") });
  });

  it("counts the CLI alone as installed, from ~/.local/bin, with or without the app", async () => {
    const bin = `${HOME}/.local/bin/agy`;
    const t = { [`${bin} --version`]: ok("1.5.14\n"), [`${bin} -p /usage --output-format json`]: ok(JSON.stringify({ status: "SUCCESS", response: "Limit Remaining: 80%" })) };
    const alone = await probeWorkerClis(runner(t), now, HOME, {}, ["antigravity"], files(bin));
    expect(alone[0]).toMatchObject({ installed: true, version: "1.5.14", signed_in: true });
    expect(alone[0]).not.toHaveProperty("app");
    expect(alone[0]!.hint).toBeUndefined();
    const withApp = await probeWorkerClis(runner(t), now, HOME, {}, ["antigravity"], files(bin, "/Applications/Antigravity.app/Contents/Info.plist"));
    expect(withApp[0]).toMatchObject({ installed: true, signed_in: true });
  });

  it("says to install the CLI when neither app nor CLI is there", async () => {
    const s = await probeWorkerClis(runner({}), now, HOME, {}, ["claude-code", "antigravity"], noApps);
    expect(s.map((c) => c.app)).toEqual([undefined, undefined]);
    expect(s.map((c) => c.hint)).toEqual([
      "Install the Claude Code CLI on the Mac: curl -fsSL https://claude.ai/install.sh | bash",
      "Install the Antigravity CLI on the Mac: curl -fsSL https://antigravity.google/cli/install.sh | bash",
    ]);
  });
});
