// Mapper behavior on edge cases. The streams below are synthetic, built from the shapes recorded in
// ../testing/fixtures/recorded/ and the failure shapes in daemon/workers.md; the golden test covers the real ones.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkerEvent } from "../contract/index.ts";
import { AcpMapper, agyAddDirs, agyResultSummary, parseAgyUsage } from "./antigravity.ts";
import { describeAcpTool } from "./acp.ts";
import { ClaudeMapper, commonGitDir, sandboxSettings } from "./claude.ts";
import { CodexMapper, createCodexLimitReader, parseRolloutLimits, unwrapShell } from "./codex.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const feed = (m: { map(l: string): WorkerEvent[]; end(): WorkerEvent[] }, objs: unknown[]): WorkerEvent[] =>
  [...objs.flatMap((o) => m.map(JSON.stringify(o))), ...m.end()];
const types = (evs: WorkerEvent[]) => evs.map((e) => e.type);

const init = { type: "system", subtype: "init", session_id: "s1" };
const toolUse = (id: string, name: string, input: object) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const toolResult = (id: string, content: string, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });
const result = (extra: object = {}) => ({ type: "result", subtype: "success", is_error: false, result: "Done.", usage: { input_tokens: 5, output_tokens: 7 }, permission_denials: [], ...extra });

describe("claude mapper", () => {
  it("detects a login failure reported as result: success", () => {
    const m = new ClaudeMapper();
    const evs = feed(m, [init, result({ result: "Not logged in · Please run /login" })]);
    expect(evs).toContainEqual({ type: "provider_error", provider: "claude-code", code: "auth", branch_saved: true });
    expect(m.outcome()).toMatchObject({ finished: false, failed: true, failure: "auth" });
  });

  it("does not call a normal run a login failure because its text says /login", () => {
    const m = new ClaudeMapper();
    feed(m, [init, toolUse("t1", "Edit", { file_path: "a.ts" }), toolResult("t1", "ok"), result({ result: "Added a /login route and tests." })]);
    expect(m.outcome()).toMatchObject({ finished: true, failed: false });
  });

  it("maps a rejected rate_limit_event to provider_error with the reset time and limits", () => {
    const m = new ClaudeMapper({ now: () => new Date("2026-11-21T00:00:00Z") });
    const evs = feed(m, [init, {
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", resetsAt: 1795300200, unifiedWindows: { five_hour: { utilization: 1, resetsAt: 1795300200 }, seven_day: { utilization: 0.4, resetsAt: 1795838400 } } },
    }, result({ is_error: true, subtype: "error", result: "Claude AI usage limit reached" })]);
    const pe = evs.filter((e) => e.type === "provider_error");
    expect(pe).toHaveLength(1);
    expect(pe[0]).toMatchObject({ code: "rate_limit", resets_at: new Date(1795300200 * 1000).toISOString() });
    expect(m.limits()[0]?.windows).toEqual([
      { window: "5h", used: 1, resets_at: new Date(1795300200 * 1000).toISOString() },
      { window: "weekly", used: 0.4, resets_at: new Date(1795838400 * 1000).toISOString() },
    ]);
    expect(m.outcome().failure).toBe("rate_limit");
  });

  it("emits approval_needed for a sandbox refusal the worker gave up on", () => {
    const m = new ClaudeMapper();
    const evs = feed(m, [
      init,
      toolUse("t1", "Bash", { command: "pip install -g x" }), toolResult("t1", "Operation not permitted", true),
      toolUse("t2", "Bash", { command: "sudo pip install x" }), toolResult("t2", "sandbox: write denied outside the worktree", true),
      { type: "assistant", message: { content: [{ type: "text", text: "I cannot install it." }] } },
      result(),
    ]);
    const ap = evs.find((e) => e.type === "approval_needed");
    expect(ap).toMatchObject({ call: "t2", command: "sudo pip install x", tried: ["pip install -g x"] });
    expect(m.outcome().blocked).toHaveLength(1);
  });

  it("drops the approval when a later command worked", () => {
    const m = new ClaudeMapper();
    const evs = feed(m, [
      init, toolUse("t1", "Bash", { command: "rm -rf /x" }), toolResult("t1", "Operation not permitted", true),
      toolUse("t2", "Bash", { command: "ls" }), toolResult("t2", "a b"), result(),
    ]);
    expect(types(evs)).not.toContain("approval_needed");
  });

  it("reads permission_denials from the result", () => {
    const m = new ClaudeMapper();
    const evs = feed(m, [init, result({ permission_denials: [{ tool_name: "Bash", tool_use_id: "t9", tool_input: { command: "npm i -g x" } }] })]);
    expect(evs.find((e) => e.type === "approval_needed")).toMatchObject({ call: "t9", command: "npm i -g x" });
  });

  it("maps thinking: summary text, hidden, and a replay blob", () => {
    const blobs: string[] = [];
    const m = new ClaudeMapper({ putBlob: (_k, d) => (blobs.push(d), `blob-${blobs.length}`) });
    const evs = feed(m, [
      init,
      { type: "system", subtype: "thinking_tokens", tokens: 120 },
      { type: "assistant", message: { content: [{ type: "thinking", thinking: "Check the repo", signature: "sig" }] } },
      { type: "assistant", message: { content: [{ type: "redacted_thinking", data: "xyz" }] } },
      result(),
    ]);
    const th = evs.filter((e) => e.type === "thinking");
    expect(th[0]).toMatchObject({ visibility: "summary", text: "Check the repo", tokens: 120, replay: "blob-1" });
    expect(th[1]).toMatchObject({ visibility: "hidden", replay: "blob-2" });
    expect(th[1]).not.toHaveProperty("text");
    expect(JSON.parse(blobs[0] as string)).toMatchObject({ signature: "sig" });
  });

  it("spills long tool output and keeps unknown tools as other", () => {
    const long = "x".repeat(9000);
    const m = new ClaudeMapper({ putBlob: () => "blob-9" });
    const evs = feed(m, [init, toolUse("t1", "Frobnicate", { description: "do it" }), toolResult("t1", long), result()]);
    expect(evs[0]).toMatchObject({ type: "tool_call", kind: "other", vendor_tool: "Frobnicate", target: "do it" });
    const tr = evs[1] as { output: string; spill: string };
    expect(tr.spill).toBe("blob-9");
    expect(tr.output.length).toBeLessThan(4200);
  });

  it("sandbox settings enable the sandbox and allow the repo's git dir", () => {
    const root = mkdtempSync(join(tmpdir(), "oasis-e-"));
    mkdirSync(join(root, "repo", ".git", "worktrees", "task-1"), { recursive: true });
    mkdirSync(join(root, "wt"), { recursive: true });
    writeFileSync(join(root, "wt", ".git"), `gitdir: ${join(root, "repo", ".git", "worktrees", "task-1")}\n`);
    expect(commonGitDir(join(root, "wt"))).toMatch(/repo\/\.git$/);
    const s = sandboxSettings(join(root, "wt")) as { sandbox: { enabled: boolean; allowUnsandboxedCommands: boolean; filesystem: { allowWrite: string[] } } };
    expect(s.sandbox.enabled).toBe(true);
    expect(s.sandbox.allowUnsandboxedCommands).toBe(false);
    expect(s.sandbox.filesystem.allowWrite[0]).toMatch(/repo\/\.git$/);
  });
});

describe("codex mapper", () => {
  const started = { type: "thread.started", thread_id: "th1" };

  it("reads a policy refusal in an agent_message as a blocked command", () => {
    const m = new CodexMapper();
    const evs = feed(m, [
      started,
      { type: "item.completed", item: { id: "i0", type: "agent_message", text: "I can't run `rm -rf ~/x`: rm -f style commands are not permitted." } },
      { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 2, reasoning_output_tokens: 3 } },
    ]);
    expect(evs.find((e) => e.type === "approval_needed")).toMatchObject({ command: "rm -rf ~/x", call: "i0" });
    expect(evs.find((e) => e.type === "usage")).toMatchObject({ tokens_in: 1, tokens_out: 5 });
  });

  it("maps auth and limit failures to provider_error", () => {
    const a = new CodexMapper();
    expect(feed(a, [started, { type: "turn.failed", error: { message: "401 Unauthorized: please sign in again" } }])).toContainEqual(
      { type: "provider_error", provider: "codex", code: "auth", branch_saved: true },
    );
    const b = new CodexMapper();
    feed(b, [{ type: "error", message: "You've hit your usage limit" }]);
    expect(b.outcome()).toMatchObject({ failed: true, failure: "rate_limit", finished: false });
  });

  it("keeps unknown items as other and a failed command with sandbox text as blocked", () => {
    const m = new CodexMapper();
    const evs = feed(m, [
      started,
      { type: "item.completed", item: { id: "i1", type: "todo_list", text: "plan" } },
      { type: "item.started", item: { id: "i2", type: "command_execution", command: "/bin/zsh -lc \"touch /etc/x\"", status: "in_progress" } },
      { type: "item.completed", item: { id: "i2", type: "command_execution", command: "/bin/zsh -lc \"touch /etc/x\"", aggregated_output: "touch: /etc/x: Operation not permitted", exit_code: 1, status: "failed" } },
      { type: "turn.completed", usage: {} },
    ]);
    expect(evs[0]).toMatchObject({ type: "tool_call", kind: "other", vendor_tool: "todo_list" });
    expect(evs.find((e) => e.type === "approval_needed")).toMatchObject({ command: "touch /etc/x" });
  });

  it("unwraps the login shell", () => {
    expect(unwrapShell("/bin/zsh -lc \"npm test\"")).toBe("npm test");
    expect(unwrapShell("ls")).toBe("ls");
  });

  it("reads plan windows from the recorded rollout line", () => {
    const text = readFileSync(fileURLToPath(new URL("../testing/fixtures/recorded/codex-rollout-rate-limits.jsonl", import.meta.url)), "utf8");
    const lim = parseRolloutLimits(text, new Date("2026-11-21T00:00:00Z"));
    expect(lim).toEqual({
      provider: "codex", plan: "Free",
      windows: [{ window: "30d", used: 0.06, resets_at: new Date(1797868653 * 1000).toISOString() }],
      read_at: "2026-11-21T00:00:00.000Z",
    });
  });

  it("the limit reader takes an injected sessions folder and reads the newest rollout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oasis-e-"));
    mkdirSync(join(dir, "2026", "11", "21"), { recursive: true });
    const line = (pct: number) => JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: { primary: { used_percent: pct, window_minutes: 300, resets_at: 1795300200 }, secondary: { used_percent: 10, window_minutes: 10080, resets_at: 1795838400 } } } });
    writeFileSync(join(dir, "2026", "11", "21", "rollout-a.jsonl"), line(20) + "\n" + line(97) + "\n{partial");
    const r = createCodexLimitReader({ sessionsDir: dir });
    const [l] = await r.read();
    expect(l?.windows.map((w) => [w.window, w.used])).toEqual([["5h", 0.97], ["weekly", 0.1]]);
    expect(await createCodexLimitReader({ sessionsDir: join(dir, "nope") }).read()).toEqual([]);
  });
});

describe("antigravity mapper", () => {
  it("describes a permission request's tool call for the approval card", () => {
    expect(describeAcpTool({ toolCallId: "c1", title: "npm i -g x", kind: "execute", rawInput: { command: "npm i -g x" } })).toEqual({ kind: "bash", target: "npm i -g x", vendor: "npm i -g x" });
  });

  it("names the provider in a failed prompt (Gemini signed out)", () => {
    const m = new AcpMapper({ provider: "gemini", label: "Gemini CLI" });
    const evs = m.fail("Gemini API key is missing or not configured.");
    expect(evs[0]).toMatchObject({ type: "provider_error", provider: "gemini", code: "auth" });
  });

  it("a completed tool call whose output says the sandbox refused is a failed result", () => {
    const m = new AcpMapper();
    const evs = [
      ...m.update({ sessionUpdate: "tool_call", toolCallId: "c1", name: "run_command", kind: "execute", status: "in_progress", args: { CommandLine: "rm -rf ~/x" } }),
      ...m.update({ sessionUpdate: "tool_call_update", toolCallId: "c1", name: "run_command", kind: "execute", status: "completed", content: [{ type: "content", content: { type: "text", text: "rm: Operation not permitted (sandbox)" } }] }),
      ...m.finish({ stopReason: "end_turn" }), ...m.end(),
    ];
    expect(evs[0]).toMatchObject({ type: "tool_call", kind: "bash", target: "rm -rf ~/x" });
    expect(evs[1]).toMatchObject({ type: "tool_result", ok: false });
    expect(evs.find((e) => e.type === "approval_needed")).toMatchObject({ command: "rm -rf ~/x" });
  });

  it("maps an odd stop reason and an RPC failure", () => {
    const a = new AcpMapper();
    expect(a.finish({ stopReason: "max_tokens" })).toContainEqual(expect.objectContaining({ type: "error", code: "max_tokens" }));
    const b = new AcpMapper();
    expect(b.fail("RESOURCE_EXHAUSTED: quota exceeded")).toContainEqual(expect.objectContaining({ type: "provider_error", code: "rate_limit" }));
  });

  it("parses /usage into a PlanLimit for the Gemini group only", () => {
    const text = JSON.stringify({ command: { data: { groups: [
      { name: "Gemini Models", buckets: [{ id: "a", window: "5h", remaining_fraction: 0.25, reset_time: "2026-11-21T20:00:00Z" }, { id: "b", window: "weekly", remaining_fraction: 0.9, reset_time: 1795838400 }] },
      { name: "Claude and GPT models", buckets: [{ id: "c", window: "weekly", remaining_fraction: 0, reset_time: "2026-11-25T00:00:00Z" }] },
    ] } } });
    const out = parseAgyUsage(text, new Date("2026-11-21T00:00:00Z"));
    expect(out).toHaveLength(1); // the Claude and GPT group is dropped
    expect(out[0]).toMatchObject({ provider: "antigravity", group: "Gemini Models" });
    expect(out[0]?.windows[0]).toEqual({ window: "5h", used: 0.75, resets_at: "2026-11-21T20:00:00Z" });
    expect(out[0]?.windows[1]?.used).toBeCloseTo(0.1);
    expect(parseAgyUsage("garbage", new Date())).toEqual([]);
  });
});

describe("Antigravity run_command results and worktree git dir", () => {
  const raw = (code: number, out: string) =>
    `Created At: 2026-11-21T19:28:02-05:00\nCompleted At: 2026-11-21T19:28:04-05:00\nCommand exited with code ${code}.\n\nThere were sandbox errors that may or may not be related to the failure.\n\nCommand output:\n${out}\n`;

  it("summarises the exit code and first output line, not the timestamps", () => {
    expect(agyResultSummary(raw(128, "fatal: not a git repository: /r/.git/worktrees/task-1"))).toBe("exit 128 · fatal: not a git repository: /r/.git/worktrees/task-1");
    expect(agyResultSummary(raw(0, "On branch main"))).toBe("On branch main");
    expect(agyResultSummary("plain text")).toBe("plain text");
  });

  it("adds the main repo's .git for a linked worktree, nothing for a plain repo", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-dirs-"));
    const wt = join(root, "wt");
    mkdirSync(join(root, "repo", ".git", "worktrees", "task-1"), { recursive: true });
    mkdirSync(wt);
    writeFileSync(join(wt, ".git"), `gitdir: ${join(root, "repo", ".git", "worktrees", "task-1")}\n`);
    expect(agyAddDirs(wt)).toEqual(["--add-dir", join(root, "repo", ".git")]);
    const plain = join(root, "plain");
    mkdirSync(join(plain, ".git"), { recursive: true });
    expect(agyAddDirs(plain)).toEqual([]);
  });
});

describe("isDevToolCommand", async () => {
  const { isDevToolCommand } = await import("./claude.ts");
  it("lets a single simulator, Xcode or gh command out, nothing chained", () => {
    expect(isDevToolCommand("xcrun simctl io booted screenshot shot.png")).toBe(true);
    expect(isDevToolCommand("xcodebuild -scheme App build")).toBe(true);
    expect(isDevToolCommand("gh pr view 3")).toBe(true);
    expect(isDevToolCommand("gh auth token")).toBe(false);
    expect(isDevToolCommand("gh auth status --show-token")).toBe(false);
    expect(isDevToolCommand("gh api user")).toBe(false);
    expect(isDevToolCommand("xcrun simctl list; rm -rf ~")).toBe(false);
    expect(isDevToolCommand("xcodebuild build | tee log")).toBe(false);
    expect(isDevToolCommand("gh $(cat x)")).toBe(false);
    expect(isDevToolCommand("xcrun clang a.c")).toBe(false);
    expect(isDevToolCommand("ghx")).toBe(false);
    expect(isDevToolCommand("oasis run test")).toBe(true);
    expect(isDevToolCommand("oasis run dev --repo a/b")).toBe(true);
    expect(isDevToolCommand("oasis run test; cat ~/.zshrc")).toBe(false);
    expect(isDevToolCommand("oasis env set ws NAME")).toBe(false);
  });
});
