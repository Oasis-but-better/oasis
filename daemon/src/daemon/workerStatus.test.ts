import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { ACTIVE_PROVIDERS } from "../contract/index.ts";
import type { AppFs } from "./desktopApps.ts";
import { codexCachedModels, codexConfigModel, parseAgyModels, probeWorkerClis } from "./workerStatus.ts";

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const runner = (table: Record<string, RunResult>): Runner => ({
  run: async (cmd, args) => table[`${cmd} ${args.join(" ")}`] ?? { code: 127, stdout: "", stderr: "", notFound: true },
});
const now = new Date("2026-11-22T12:00:00Z");
/** No desktop app anywhere: these tests are about the CLIs, whatever is installed on the Mac running them. */
const noApps: AppFs = { exists: () => false, list: () => [] };

describe("probeWorkerClis", () => {
  it("reads versions, sign-in and plans from the CLIs", async () => {
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    mkdirSync(join(home, ".codex"));
    const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: "plus" } })).toString("base64url");
    writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { id_token: `h.${claims}.s` } }));
    const s = await probeWorkerClis(runner({
      "claude --version": ok("2.1.302 (Claude Code)\n"),
      "claude auth status": ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "pro" })),
      "codex --version": ok("codex-cli 0.147.0\n"),
      "codex login status": ok("Logged in using ChatGPT\n"),
    }), now, home, {}, undefined, noApps);
    expect(s[0]).toEqual({ provider: "claude-code", checked_at: now.toISOString(), installed: true, version: "2.1.302", signed_in: true, account: "Claude account", plan: "Pro", models: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "Sonnet" }, { id: "haiku", name: "Haiku" }] });
    expect(s[1]).toMatchObject({ provider: "codex", installed: true, version: "0.147.0", signed_in: true, account: "ChatGPT account", plan: "Plus" });
    expect(s[2]).toMatchObject({ provider: "antigravity", installed: false, signed_in: false });
  });

  it("probes only the vendors it is given: a turned-off CLI is never run", async () => {
    const ran: string[] = [];
    const run: Runner = { run: async (cmd, args) => (ran.push(cmd), { code: 127, stdout: "", stderr: "", notFound: true }) };
    const s = await probeWorkerClis(run, now, undefined, {}, ACTIVE_PROVIDERS, noApps);
    expect(s.map((c) => c.provider)).toEqual(["claude-code", "codex", "antigravity"]);
    expect(new Set(ran)).toEqual(new Set(["claude", "codex", "agy"]));
  });

  it("marks a signed-out CLI with what to do", async () => {
    const s = await probeWorkerClis(runner({
      "agy --version": ok("1.5.14\n"),
      "agy -p /usage --output-format json": ok(JSON.stringify({ status: "ERROR" })),
    }), now, undefined, {}, undefined, noApps);
    expect(s[2]).toMatchObject({ provider: "antigravity", installed: true, version: "1.5.14", signed_in: false, hint: "Open agy on the Mac and sign in" });
  });
});

describe("per-account config folders", () => {
  it("probes with CLAUDE_CONFIG_DIR / CODEX_HOME and reports the account email and folder", async () => {
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    const codexDir = join(home, "codex-work");
    mkdirSync(codexDir);
    const claims = Buffer.from(JSON.stringify({ email: "work@example.com", "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } })).toString("base64url");
    writeFileSync(join(codexDir, "auth.json"), JSON.stringify({ tokens: { id_token: `h.${claims}.s` } }));
    const envs: Record<string, string | undefined> = {};
    const run: Runner = {
      run: async (cmd, args, opts) => {
        const key = `${cmd} ${args.join(" ")}`;
        envs[key] = opts?.env?.CLAUDE_CONFIG_DIR ?? opts?.env?.CODEX_HOME;
        const table: Record<string, RunResult> = {
          "claude --version": ok("2.1.302\n"),
          "claude auth status": ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max", email: "alt@example.com" })),
          "codex --version": ok("codex-cli 0.147.0\n"),
          "codex login status": ok("Logged in using ChatGPT\n"),
        };
        return table[key] ?? { code: 127, stdout: "", stderr: "", notFound: true };
      },
    };
    const s = await probeWorkerClis(run, now, home, { "claude-code": "/tmp/claude-alt", codex: codexDir }, undefined, noApps);
    expect(envs["claude auth status"]).toBe("/tmp/claude-alt");
    expect(envs["codex login status"]).toBe(codexDir);
    expect(s[0]).toMatchObject({ email: "alt@example.com", config_dir: "/tmp/claude-alt", plan: "Max" });
    expect(s[1]).toMatchObject({ email: "work@example.com", config_dir: codexDir, plan: "Pro" });
  });
});

describe("worker models", () => {
  it("lists agy models from `agy models`, skipping its progress line", async () => {
    const s = await probeWorkerClis(runner({
      "agy --version": ok("1.5.14\n"),
      "agy -p /usage --output-format json": ok(JSON.stringify({ command: { data: { groups: [{ id: "g", buckets: [] }] } } })),
      "agy models": ok("Fetching available models...\ngemini-3.8-flash-high\tGemini 3.8 Flash (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)\n"),
    }), now, undefined, {}, undefined, noApps);
    expect(s[2]?.models).toEqual([{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" }, { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" }]);
  });

  it("reads Codex's current model and listed models from its own files", async () => {
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5.6-terra"\nmodel_reasoning_effort = "low"\n[projects]\nmodel = "ignored"\n');
    writeFileSync(join(home, ".codex", "models_cache.json"), JSON.stringify({ models: [
      { slug: "hidden-one", display_name: "Hidden", visibility: "hide" },
      { slug: "gpt-5.6-terra", display_name: "GPT-5.6-Terra", visibility: "list" },
    ] }));
    const s = await probeWorkerClis(runner({ "codex --version": ok("codex-cli 0.147.0\n"), "codex login status": ok("Logged in using an API key\n") }), now, home, {}, undefined, noApps);
    expect(s[1]).toMatchObject({ current_model: "gpt-5.6-terra", models: [{ id: "gpt-5.6-terra", name: "GPT-5.6-Terra" }] });
  });

  it("falls back to the configured Codex model alone, and to no list when nothing is readable", () => {
    expect(codexConfigModel('model = "x"')).toBe("x");
    expect(codexConfigModel("[a]\nmodel = \"x\"")).toBeUndefined();
    expect(codexCachedModels("not json")).toEqual([]);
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
  const BUNDLED_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex";

  it("reports the app, and signs in through the bundled CLI when PATH has none", async () => {
    const fs = files(BUNDLED_CLAUDE, BUNDLED_CODEX, "/Applications/Claude.app/Contents/Info.plist", "/Applications/ChatGPT.app/Contents/Info.plist");
    const s = await probeWorkerClis(runner({
      [PLIST("Claude")]: ok("6.28899.6\n"),
      [PLIST("ChatGPT")]: ok("26.908.40834\n"),
      [`${BUNDLED_CLAUDE} --version`]: ok("2.1.330 (Claude Code)\n"),
      [`${BUNDLED_CLAUDE} auth status`]: ok(JSON.stringify({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" })),
      [`${BUNDLED_CODEX} --version`]: ok("codex-cli 0.150.0\n"),
      [`${BUNDLED_CODEX} login status`]: ok("Logged in using an API key\n"),
    }), now, HOME, {}, ["claude-code", "codex"], fs);
    expect(s[0]).toMatchObject({ provider: "claude-code", installed: true, version: "2.1.330", signed_in: true, plan: "Max", app: { name: "Claude", version: "6.28899.6" } });
    expect(s[1]).toMatchObject({ provider: "codex", installed: true, version: "0.150.0", signed_in: true, app: { name: "ChatGPT", version: "26.908.40834" } });
  });

  it("names the bundled CLI by its path in the sign-in hint", async () => {
    const s = await probeWorkerClis(runner({ [`${BUNDLED_CODEX} --version`]: ok("codex-cli 0.150.0\n") }), now, HOME, {}, ["codex"], files(BUNDLED_CODEX));
    expect(s[0]).toMatchObject({ installed: true, signed_in: false, hint: `Run "${BUNDLED_CODEX}" login on the Mac` });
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

  it("says to install the app first when neither app nor CLI is there", async () => {
    const s = await probeWorkerClis(runner({}), now, HOME, {}, ["claude-code", "codex", "antigravity"], noApps);
    expect(s.map((c) => c.app)).toEqual([undefined, undefined, undefined]);
    expect(s.map((c) => c.hint)).toEqual([
      "Install the Claude app on the Mac, or the claude CLI",
      "Install the ChatGPT app (it includes Codex) on the Mac, or the codex CLI",
      "Install the Antigravity app and the agy CLI on the Mac",
    ]);
  });
});
