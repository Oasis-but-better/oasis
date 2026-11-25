// Adapters against the fake worker CLI (real child processes, no live vendor CLI).

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { WorkerEvent } from "../contract/index.ts";
import { AntigravityAdapter } from "./antigravity.ts";
import { ClaudeAdapter } from "./claude.ts";
import { CodexAdapter } from "./codex.ts";
import { spawnRunner, type ProcSpec } from "./process.ts";

const fakeCli = fileURLToPath(new URL("../testing/fakeWorkerCli.mjs", import.meta.url));
const fakeAcp = fileURLToPath(new URL("./fakeAcpAgent.mjs", import.meta.url));
const rec = (n: string) => fileURLToPath(new URL(`../testing/fixtures/recorded/${n}`, import.meta.url));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "oasis-e-ad-"));
  const calls: ProcSpec[] = [];
  const run = (s: ProcSpec) => (calls.push(s), spawnRunner(s));
  return { dir, calls, run, spec: { task: 1, cwd: dir, brief: "do the thing", env: { OASIS_TEST_KEY: "sekret-value-123" } } };
}

async function collect(it: AsyncIterable<WorkerEvent>): Promise<WorkerEvent[]> {
  const out: WorkerEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("claude adapter", () => {
  it("runs the CLI with the sandbox, project-only settings and auto mode, and maps the stream", async () => {
    const { dir, calls, run, spec } = setup();
    const a = new ClaudeAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, rec("claude-hello.ndjson")] });
    await a.start({ ...spec, contextLimit: 400_000 });
    const evs = await collect(a.events(1));
    expect(evs.map((e) => e.type)).toEqual(["tool_call", "tool_result", "message", "usage"]);
    const out = await a.result(1);
    expect(out).toMatchObject({ finished: true, failed: false, stopped: false, blocked: [] });
    expect(a.sessionId(1)).toBe("00000000-0000-0000-0000-000000000001");

    const args = calls[0]?.args ?? [];
    const cli = args.slice(2);
    expect(cli.slice(0, 8)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "auto", "--setting-sources", "user,project,local"]);
    expect(cli).toContain("--settings");
    expect(cli.at(-1)).toBe("do the thing");
    expect(cli[cli.indexOf("--autocompact") + 1]).toBe("400000");
    const settings = JSON.parse(readFileSync(cli[cli.indexOf("--settings") + 1] as string, "utf8")) as { sandbox: { enabled: boolean } };
    expect(settings.sandbox.enabled).toBe(true);
    // Secrets only as env vars.
    expect(args.join(" ")).not.toContain("sekret-value-123");
    expect(calls[0]?.env).toEqual({ OASIS_TEST_KEY: "sekret-value-123" });
    expect(calls[0]?.stdin).toBe("ignore");
  });

  it("passes --model only when a model is chosen, on a resume too", async () => {
    const { dir, calls, run, spec } = setup();
    const a = new ClaudeAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, rec("claude-hello.ndjson")] });
    await a.start({ ...spec, model: "sonnet" });
    await collect(a.events(1));
    await a.result(1);
    const first = (calls[0]?.args ?? []).slice(2);
    expect(first[first.indexOf("--model") + 1]).toBe("sonnet");
    a.setModel(1, "haiku");
    await a.send(1, "more");
    await collect(a.events(1));
    const second = (calls[1]?.args ?? []).slice(2);
    expect(second[second.indexOf("--model") + 1]).toBe("haiku");
    expect(second).toContain("--resume");
    const b = setup();
    const plain = new ClaudeAdapter({ run: b.run, rawDir: b.dir, bin: process.execPath, prefixArgs: [fakeCli, rec("claude-hello.ndjson")] });
    await plain.start(b.spec);
    await collect(plain.events(1));
    expect(b.calls[0]?.args).not.toContain("--model");
  });

  it("keeps a raw log with secrets scrubbed, and resumes with --resume", async () => {
    const { dir, calls, run, spec } = setup();
    const file = join(dir, "s.ndjson");
    writeFileSync(file, [
      JSON.stringify({ type: "system", subtype: "init", session_id: "sess-9" }),
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "token sekret-value-123 ok" }] } }),
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", usage: {} }),
    ].join("\n"));
    const a = new ClaudeAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, file], secrets: () => ["sekret-value-123"] });
    await a.start(spec);
    await collect(a.events(1));
    await a.result(1);
    const raw = readFileSync(a.rawLog(1) as string, "utf8");
    expect(raw).toContain("[redacted]");
    expect(raw).not.toContain("sekret-value-123");
    await a.send(1, "again");
    await collect(a.events(1));
    const second = calls[1]?.args ?? [];
    expect(second[second.indexOf("--resume") + 1]).toBe("sess-9");
    expect(second.at(-1)).toBe("again");
    expect(a.rawLog(1)).toMatch(/run2/);
  });

  it("reports an exit with no result as a provider_error and an error", async () => {
    const { dir, run, spec } = setup();
    const file = join(dir, "empty.ndjson");
    writeFileSync(file, JSON.stringify({ type: "system", subtype: "init", session_id: "x" }) + "\n");
    const a = new ClaudeAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, file, "--exit", "3"] });
    await a.start(spec);
    const evs = await collect(a.events(1));
    expect(evs.map((e) => e.type)).toEqual(["provider_error", "error"]);
    expect(await a.result(1)).toMatchObject({ finished: false, failed: true, failure: "exit" });
  });

  it("stop ends the run without an error", async () => {
    const { dir, run, spec } = setup();
    const a = new ClaudeAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, rec("claude-hello.ndjson"), "--delay", "400"] });
    await a.start(spec);
    setTimeout(() => void a.stop(1), 50);
    const evs = await collect(a.events(1));
    expect(evs).toEqual([]);
    expect(await a.result(1)).toMatchObject({ stopped: true, failed: false });
  });
});

describe("codex adapter", () => {
  it("passes -m for a chosen model, on a resume too", async () => {
    const { dir, calls, run, spec } = setup();
    const a = new CodexAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, rec("codex-hello.ndjson")], sessionsDir: join(dir, "none") });
    await a.start({ ...spec, model: "gpt-5.6-luna" });
    await collect(a.events(1));
    await a.result(1);
    expect((calls[0]?.args ?? []).slice(2)).toEqual(["exec", "--json", "--sandbox", "workspace-write", "-m", "gpt-5.6-luna", "do the thing"]);
    a.setModel(1, undefined);
    await a.send(1, "more");
    await collect(a.events(1));
    expect(calls[1]?.args ?? []).not.toContain("-m");
  });

  it("launches exec --json with the workspace-write sandbox and resumes by thread id", async () => {
    const { dir, calls, run, spec } = setup();
    const a = new CodexAdapter({ run, rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, rec("codex-hello.ndjson")], sessionsDir: join(dir, "none") });
    await a.start({ ...spec, contextLimit: 300_000 });
    const evs = await collect(a.events(1));
    expect(evs.map((e) => e.type)).toEqual(["message", "tool_call", "tool_result", "tool_call", "tool_result", "message", "usage"]);
    expect(await a.result(1)).toMatchObject({ finished: true });
    const first = (calls[0]?.args ?? []).slice(2);
    expect(first).toEqual(["exec", "--json", "--sandbox", "workspace-write", "-c", "model_auto_compact_token_limit=300000", "do the thing"]);
    expect(calls[0]?.stdin).toBe("ignore");

    await a.send(1, "more");
    await collect(a.events(1));
    const second = (calls[1]?.args ?? []).slice(2);
    expect(second.slice(0, 3)).toEqual(["exec", "resume", "--json"]);
    expect(second).toContain('sandbox_mode="workspace-write"');
    expect(second.slice(-2)).toEqual(["00000000-0000-0000-0000-000000000001", "more"]);
    expect(await a.readLimits()).toEqual([]);
  });
});

describe("antigravity adapter", () => {
  const make = (extra: string[] = []) => {
    const s = setup();
    const a = new AntigravityAdapter({ run: s.run, rawDir: s.dir, bin: process.execPath, prefixArgs: [fakeAcp, rec("agy-acp-hello.ndjson"), ...extra] });
    return { ...s, a };
  };

  it("drives ACP: initialize, session/new, set_mode auto, prompt; a second prompt reuses the process", async () => {
    const { a, spec, calls } = make();
    await a.start(spec);
    const evs = await collect(a.events(1));
    expect(evs.map((e) => e.type)).toEqual(["thinking", "tool_call", "tool_result", "thinking", "message", "thinking", "usage"]);
    expect(await a.result(1)).toMatchObject({ finished: true, failed: false });
    expect(a.sessionId(1)).toBe("sess-fake");
    await a.send(1, "and again");
    const more = await collect(a.events(1));
    expect(more.at(-1)?.type).toBe("usage");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args.at(-1)).toBe("acp");
    expect(calls[0]?.stdin).toBe("pipe");
    expect(readFileSync(a.rawLog(1) as string, "utf8")).toContain("session/update");
    await a.stop(1);
  });

  it("sets the chosen model on the ACP session before the prompt, and again after a retry changes it", async () => {
    const { a, spec } = make(["--echo-model"]);
    await a.start({ ...spec, model: "claude-sonnet-4-6" });
    const first = await collect(a.events(1));
    expect(first.find((e) => e.type === "message")).toMatchObject({ text: expect.stringContaining("model=claude-sonnet-4-6") });
    a.setModel(1, "gpt-oss-120b-medium");
    await a.send(1, "again");
    const second = await collect(a.events(1));
    expect(JSON.stringify(second)).toContain("model=gpt-oss-120b-medium");
    await a.stop(1);
  });

  it("sets no model when none is chosen", async () => {
    const { a, spec } = make(["--echo-model"]);
    await a.start(spec);
    expect(JSON.stringify(await collect(a.events(1)))).not.toContain("model=");
    await a.stop(1);
  });

  it("answers a permission request with reject and reports the command for approval", async () => {
    const { a, spec } = make(["--permission", "brew install jq"]);
    await a.start(spec);
    const evs = await collect(a.events(1));
    expect(evs.find((e) => e.type === "approval_needed")).toMatchObject({ command: "brew install jq" });
    expect((await a.result(1)).blocked[0]?.command).toBe("brew install jq");
    await a.stop(1);
  });

  it("maps an RPC failure on the prompt to provider_error", async () => {
    const { a, spec } = make(["--fail-prompt", "RESOURCE_EXHAUSTED: quota exceeded"]);
    await a.start(spec);
    const evs = await collect(a.events(1));
    expect(evs.map((e) => e.type)).toEqual(["provider_error", "error"]);
    expect(await a.result(1)).toMatchObject({ failed: true, failure: "rate_limit" });
    await a.stop(1);
  });

  it("reads quota through the injected runner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oasis-e-ad-"));
    const file = join(dir, "usage.ndjson");
    writeFileSync(file, JSON.stringify({ command: { data: { groups: [{ name: "Gemini Models", buckets: [{ id: "a", window: "5h", remaining_fraction: 0.5, reset_time: "2026-11-21T20:00:00Z" }] }] } } }) + "\n");
    const calls: ProcSpec[] = [];
    const a = new AntigravityAdapter({ run: (s) => (calls.push(s), spawnRunner(s)), rawDir: dir, bin: process.execPath, prefixArgs: [fakeCli, file] });
    const limits = await a.readLimits();
    expect(limits[0]).toMatchObject({ provider: "antigravity", group: "Gemini Models" });
    expect(calls[0]?.args.slice(-4)).toEqual(["-p", "/usage", "--output-format", "json"]);
  });
});
