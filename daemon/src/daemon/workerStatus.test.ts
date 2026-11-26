import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { ACTIVE_PROVIDERS } from "../contract/index.ts";
import { codexCachedModels, codexConfigModel, parseAgyModels, probeWorkerClis } from "./workerStatus.ts";

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });
const runner = (table: Record<string, RunResult>): Runner => ({
  run: async (cmd, args) => table[`${cmd} ${args.join(" ")}`] ?? { code: 127, stdout: "", stderr: "", notFound: true },
});
const now = new Date("2026-11-22T12:00:00Z");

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
    }), now, home);
    expect(s[0]).toEqual({ provider: "claude-code", checked_at: now.toISOString(), installed: true, version: "2.1.302", signed_in: true, account: "Claude account", plan: "Pro", models: [{ id: "opus", name: "Opus" }, { id: "sonnet", name: "Sonnet" }, { id: "haiku", name: "Haiku" }] });
    expect(s[1]).toMatchObject({ provider: "codex", installed: true, version: "0.147.0", signed_in: true, account: "ChatGPT account", plan: "Plus" });
    expect(s[2]).toMatchObject({ provider: "antigravity", installed: false, signed_in: false });
  });

  it("probes only the vendors it is given: a turned-off CLI is never run", async () => {
    const ran: string[] = [];
    const run: Runner = { run: async (cmd, args) => (ran.push(cmd), { code: 127, stdout: "", stderr: "", notFound: true }) };
    const s = await probeWorkerClis(run, now, undefined, {}, ACTIVE_PROVIDERS);
    expect(s.map((c) => c.provider)).toEqual(["claude-code", "codex", "antigravity"]);
    expect(new Set(ran)).toEqual(new Set(["claude", "codex", "agy"]));
  });

  it("marks a signed-out CLI with what to do", async () => {
    const s = await probeWorkerClis(runner({
      "agy --version": ok("1.5.14\n"),
      "agy -p /usage --output-format json": ok(JSON.stringify({ status: "ERROR" })),
    }), now);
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
    const s = await probeWorkerClis(run, now, home, { "claude-code": "/tmp/claude-alt", codex: codexDir });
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
    }), now);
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
    const s = await probeWorkerClis(runner({ "codex --version": ok("codex-cli 0.147.0\n"), "codex login status": ok("Logged in using an API key\n") }), now, home);
    expect(s[1]).toMatchObject({ current_model: "gpt-5.6-terra", models: [{ id: "gpt-5.6-terra", name: "GPT-5.6-Terra" }] });
  });

  it("falls back to the configured Codex model alone, and to no list when nothing is readable", () => {
    expect(codexConfigModel('model = "x"')).toBe("x");
    expect(codexConfigModel("[a]\nmodel = \"x\"")).toBeUndefined();
    expect(codexCachedModels("not json")).toEqual([]);
    expect(parseAgyModels("Fetching...\n")).toEqual([]);
  });
});
