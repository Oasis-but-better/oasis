// The runner with scripted processes: no agent CLI, no network. Lines are in Claude's stream-json shape.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBus } from "../core/bus.ts";
import { systemClock } from "../core/clock.ts";
import type { BusTopics } from "../core/interfaces.ts";
import { BlobStore } from "../inbox/blobs.ts";
import { InboxStore } from "../inbox/store.ts";
import { Store } from "../store/index.ts";
import type { Invocation } from "./adapter.ts";
import { claudeAdapter } from "./claude.ts";
import { Runner, type RunnerOptions } from "./runner.ts";
import type { ProcessExit, Spawner } from "./spawn.ts";

interface Script {
  lines?: string[];
  stderr?: string[];
  code?: number | null;
  /** Stay alive until a signal that is not ignored. */
  hold?: boolean;
  ignore?: NodeJS.Signals[];
  /** Runs when the process starts (inspect files, write messages). */
  onStart?: (inv: Invocation) => void;
}

const init = (id: string) => JSON.stringify({ type: "system", subtype: "init", session_id: id });
const result = (text: string, o: { is_error?: boolean; denials?: string[]; errors?: string[] } = {}) =>
  JSON.stringify({ type: "result", is_error: o.is_error ?? false, result: text, errors: o.errors, permission_denials: (o.denials ?? []).map((t) => ({ tool_name: t })) });

let dir: string;
let store: Store;
let inbox: InboxStore;
let runner: Runner;
let scripts: Script[];
let calls: Invocation[];
let signals: NodeJS.Signals[];
let dropped: string[];

const spawner: Spawner = (inv, o) => {
  calls.push(inv);
  const s = scripts.shift() ?? { lines: [result("")], code: 0 };
  s.onStart?.(inv);
  let over = false;
  let end!: (r: ProcessExit) => void;
  const exited = new Promise<ProcessExit>((r) => (end = (x) => ((over = true), r(x))));
  queueMicrotask(async () => {
    await new Promise((r) => setTimeout(r, 5));
    if (over) return;
    for (const l of s.lines ?? []) o.onLine(l);
    for (const l of s.stderr ?? []) o.onStderrLine(l);
    if (!s.hold) end({ code: s.code ?? 0, signal: null });
  });
  return {
    pid: 4242,
    kill(sig) {
      signals.push(sig);
      if (s.hold && !(s.ignore ?? []).includes(sig)) end({ code: null, signal: sig });
    },
    exited,
  };
};

const make = (options: RunnerOptions = {}) =>
  new Runner({
    store, inbox, bus: createBus<BusTopics>(), clock: systemClock,
    adapters: { "claude-code": claudeAdapter, antigravity: { ...claudeAdapter, name: "antigravity", label: "Antigravity" } },
    resolveBin: async () => "/bin/claude",
    url: () => "ws://127.0.0.1:1",
    mcpCommand: { command: "node", args: ["main.js", "mcp-mail"] },
    dropToken: (h) => dropped.push(h),
    spawner,
    options: { replyGraceMs: 40, askGraceMs: 40, killMs: 40, ...options },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-runner-"));
  store = new Store({ dataDir: join(dir, "data") });
  inbox = new InboxStore(store, systemClock);
  scripts = [];
  calls = [];
  signals = [];
  dropped = [];
  store.upsert("workspaces", "w1", { id: "w1", name: "W One", folder: dir, repos: [], archived: false }, "w1");
  runner = make();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const ask = (text: string, opts: { session?: string; agent?: "claude-code" | "antigravity" } = {}) => {
  const t = inbox.createThread({ workspace: "w1", agent: opts.agent ?? "claude-code", title: text, ...(opts.session ? { session: opts.session } : {}) });
  inbox.addMessage({ thread: t.id, sender: "owner", kind: "ask", body: text });
  return t.id;
};
const msgs = (t: string) => inbox.messages(t).map((m) => `${m.sender}/${m.kind}${m.synthesized ? "*" : ""}: ${m.body}`);
const outcomes = (t: string) => inbox.runsOf(t).map((r) => r.outcome);
const settle = async (t: string) => {
  runner.kick(t);
  await runner.idle();
};

describe("end without a tool call", () => {
  it("synthesizes a reply from the final text", async () => {
    scripts.push({ lines: [init("s1"), result("All done.")] });
    const t = ask("do it");
    await settle(t);
    expect(msgs(t)).toEqual(["owner/ask: do it", "agent/reply*: All done."]);
    expect(inbox.view(t).status).toBe("replied");
    expect(outcomes(t)).toEqual(["synthesized"]);
    expect(inbox.thread(t)!.session).toBe("s1");
    expect(inbox.messages(t)[1]!.worked_ms).toBeGreaterThanOrEqual(0);
  });

  it("exit code 2 with text becomes a question", async () => {
    scripts.push({ lines: [init("s1"), result("Which branch?")], code: 2 });
    const t = ask("do it");
    await settle(t);
    expect(msgs(t)[1]).toBe("agent/question*: Which branch?");
    expect(inbox.view(t).status).toBe("question");
    expect(outcomes(t)).toEqual(["asked"]);
  });

  it("a failure with no text leaves a system note and status failed, never working", async () => {
    scripts.push({ lines: [init("s1"), result("", { is_error: true })], code: 1, stderr: ["boom: it broke"] });
    const t = ask("do it");
    await settle(t);
    expect(msgs(t)[1]).toBe("system/note: Claude stopped: boom: it broke. Reply to try again.");
    expect(inbox.view(t)).toMatchObject({ status: "failed" });
    expect(outcomes(t)).toEqual(["failed"]);
  });

  it("an error result carries its reason into the note", async () => {
    scripts.push({ lines: [init("s1"), result("", { is_error: true, errors: ["Credit balance too low"] })], code: 1 });
    // The parser puts `errors` into the text for an error result with no `result`.
    const t = ask("do it");
    await settle(t);
    expect(msgs(t)[1]).toContain("Claude stopped: Credit balance too low");
  });

  it("no output at all and a signal still ends the thread", async () => {
    scripts.push({ lines: [], code: null });
    const t = ask("do it");
    await settle(t);
    expect(inbox.view(t).status).toBe("failed");
    expect(msgs(t)[1]).toContain("Claude stopped:");
  });

  it("a usage limit is its own outcome", async () => {
    scripts.push({ lines: [init("s1"), JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }), result("", { is_error: true })], code: 1 });
    const t = ask("do it");
    await settle(t);
    expect(outcomes(t)).toEqual(["limit_hit"]);
    expect(msgs(t)[1]).toContain("usage limit");
  });

  it("denials become one system note naming the tools", async () => {
    scripts.push({ lines: [init("s1"), result("Could not write.", { denials: ["Bash", "Edit", "Bash"] })] });
    const t = ask("do it");
    await settle(t);
    const notes = msgs(t).filter((m) => m.startsWith("system/note"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("Bash, Edit");
    expect(inbox.runsOf(t)[0]!.denials).toBe(JSON.stringify(["Bash", "Edit"]));
    expect(inbox.sessionView(t, dir).runs[0]!.denials).toEqual(["Bash", "Edit"]);
  });
});

describe("resume", () => {
  it("resumes the stored session with the owner's new message only", async () => {
    scripts.push({ lines: [init("s1"), result("first")] });
    const t = ask("one");
    await settle(t);
    scripts.push({ lines: [init("s1"), result("second")] });
    inbox.addMessage({ thread: t, sender: "owner", kind: "ask", body: "two" });
    await settle(t);
    expect(calls[1]!.args).toContain("--resume");
    expect(calls[1]!.args[calls[1]!.args.indexOf("--resume") + 1]).toBe("s1");
    expect(calls[1]!.args.at(-1)).toBe("two");
    expect(inbox.runsOf(t).map((r) => r.vendor_session)).toEqual(["s1", "s1"]);
  });

  it("a resume that ends before any session id starts once fresh, with a note and the transcript", async () => {
    scripts.push({ lines: [result("", { is_error: true, errors: ["No conversation found"] })], code: 1 });
    scripts.push({ lines: [init("s2"), result("fresh answer")] });
    const t = ask("continue", { session: "gone-1" });
    await settle(t);
    expect(outcomes(t)).toEqual(["resume_failed", "synthesized"]);
    expect(calls[0]!.args).toContain("--resume");
    expect(calls[1]!.args).not.toContain("--resume");
    expect(msgs(t).some((m) => m.startsWith("system/note: Claude could not resume"))).toBe(true);
    expect(inbox.thread(t)!.session).toBe("s2");
    expect(inbox.view(t).status).toBe("replied");
  });

  it("does not retry twice", async () => {
    scripts.push({ lines: [result("", { is_error: true })], code: 1 });
    scripts.push({ lines: [result("", { is_error: true })], code: 1 });
    const t = ask("continue", { session: "gone-1" });
    await settle(t);
    expect(calls).toHaveLength(2);
    expect(inbox.view(t).status).toBe("failed");
  });

  it("fresh starts a new session with the transcript as the brief", async () => {
    scripts.push({ lines: [init("s1"), result("first answer")] });
    const t = ask("one");
    await settle(t);
    scripts.push({ lines: [init("s9"), result("again")] });
    inbox.addMessage({ thread: t, sender: "owner", kind: "ask", body: "two" });
    runner.kick(t, { fresh: true });
    await runner.idle();
    expect(calls[1]!.args).not.toContain("--resume");
    const prompt = calls[1]!.args.at(-1)!;
    expect(prompt).toContain("Owner:\none");
    expect(prompt).toContain("Claude:\nfirst answer");
    expect(prompt).toContain("New message from the owner:\n\ntwo");
    expect(inbox.thread(t)!.session).toBe("s9");
  });

  it("the system note about a run is not part of the transcript", async () => {
    scripts.push({ lines: [init("s1"), result("", { is_error: true })], code: 1 });
    const t = ask("one");
    await settle(t);
    scripts.push({ lines: [init("s2"), result("ok")] });
    inbox.addMessage({ thread: t, sender: "owner", kind: "ask", body: "two" });
    runner.kick(t, { fresh: true });
    await runner.idle();
    expect(calls[1]!.args.at(-1)).not.toContain("stopped");
  });

  it("fresh brief after hand-over labels earlier replies by their own message.agent", async () => {
    scripts.push({ lines: [init("s1"), result("first answer")] });
    const t = ask("one");
    await settle(t);
    inbox.setAgent(t, "antigravity");
    inbox.addMessage({ thread: t, sender: "system", kind: "note", body: "Handed over to Antigravity" });
    inbox.addMessage({ thread: t, sender: "owner", kind: "ask", body: "two" });
    scripts.push({ lines: [init("s2"), result("second answer")] });
    runner.kick(t, { fresh: true });
    await runner.idle();
    const prompt = calls[1]!.args.at(-1)!;
    expect(prompt).toContain("Owner:\none");
    expect(prompt).toContain("Claude:\nfirst answer");
    expect(prompt).not.toContain("Handed over to Antigravity");
    expect(prompt).toContain("New message from the owner:\n\ntwo");
  });
});

describe("one run at a time per thread, four per Mac", () => {
  it("a message sent during a run waits and starts the next turn", async () => {
    scripts.push({ lines: [init("s1"), result("first")], onStart: () => undefined });
    scripts.push({ lines: [init("s1"), result("second")] });
    const t = ask("one");
    runner.kick(t);
    await until(() => inbox.view(t).status === "working");
    inbox.addMessage({ thread: t, sender: "owner", kind: "ask", body: "two" });
    runner.kick(t);
    expect(runner.isBusy(t)).toBe(true);
    await runner.idle();
    // First turn answers "one" (its prompt was built at start), the second resumes with "two".
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args.at(-1)).toContain("two");
    expect(inbox.view(t).status).toBe("replied");
  });

  it("extra runs wait as queued", async () => {
    runner = make({ maxRuns: 1 });
    scripts.push({ lines: [init("a"), result("A")], hold: false });
    scripts.push({ lines: [init("b"), result("B")] });
    const a = ask("a");
    const b = ask("b");
    runner.kick(a);
    runner.kick(b);
    expect(inbox.view(b).status).toBe("queued");
    expect(runner.activeCount).toBe(1);
    await runner.idle();
    expect(inbox.view(a).status).toBe("replied");
    expect(inbox.view(b).status).toBe("replied");
    expect(calls).toHaveLength(2);
  });
});

describe("tokens and files", () => {
  it("the token and config exist only during the run, and the token is not in argv", async () => {
    let cfgPath = "";
    let mode = 0;
    let token = "";
    scripts.push({
      lines: [init("s1"), result("ok")],
      onStart: (inv) => {
        cfgPath = inv.args[inv.args.indexOf("--mcp-config") + 1]!;
        mode = statSync(cfgPath).mode & 0o777;
        const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as { mcpServers: { oasis: { env: Record<string, string> } } };
        token = cfg.mcpServers.oasis.env.OASIS_TOKEN!;
        expect(cfg.mcpServers.oasis.env).toMatchObject({ OASIS_URL: "ws://127.0.0.1:1" });
        expect(JSON.stringify(inv)).not.toContain(token);
        expect(store.isTokenValid(sha(token))).toBe(true);
      },
    });
    const t = ask("go");
    await settle(t);
    expect(mode).toBe(0o600);
    expect(existsSync(cfgPath)).toBe(false);
    expect(store.isTokenValid(sha(token))).toBe(false);
    expect(dropped).toHaveLength(1);
    const run = inbox.runsOf(t)[0]!;
    expect(statSync(run.log_path!).mode & 0o777).toBe(0o600);
    expect(readFileSync(run.log_path!, "utf8")).toContain('"subtype":"init"');
    expect(run.token_hash).toBeNull();
  });
});

function sha(token: string): string {
  // Same as server/pairing.hashToken, which the runner uses.
  return require_hash(token);
}
import { hashToken } from "../server/pairing.ts";
const require_hash = hashToken;

describe("stopping", () => {
  it("done stops the run: SIGTERM, outcome stopped, status stopped", async () => {
    scripts.push({ lines: [init("s1")], hold: true });
    const t = ask("long job");
    runner.kick(t);
    await until(() => inbox.view(t).status === "working");
    runner.stop(t);
    await runner.idle();
    expect(signals).toEqual(["SIGTERM"]);
    expect(outcomes(t)).toEqual(["stopped"]);
    expect(inbox.view(t).status).toBe("stopped");
  });

  it("kills a process that ignores SIGTERM", async () => {
    scripts.push({ lines: [init("s1")], hold: true, ignore: ["SIGTERM"] });
    const t = ask("stubborn");
    runner.kick(t);
    await until(() => inbox.view(t).status === "working");
    runner.stop(t);
    await runner.idle();
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("after a reply, waits for exit, then SIGTERM, then SIGKILL", async () => {
    scripts.push({ lines: [init("s1")], hold: true, ignore: ["SIGTERM"] });
    const t = ask("job");
    runner.kick(t);
    await until(() => inbox.view(t).status === "working");
    const run = inbox.runsOf(t)[0]!;
    inbox.addMessage({ thread: t, sender: "agent", kind: "reply", body: "done", run: run.id });
    inbox.setStatus(t, "replied");
    runner.noteTool(run.id, "reply");
    expect(signals).toEqual([]);
    await runner.idle();
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(outcomes(t)).toEqual(["replied"]);
    expect(inbox.view(t).status).toBe("replied");
  });

  it("the hard cap stops the run and adds a note", async () => {
    runner = make({ maxMs: 30 });
    scripts.push({ lines: [init("s1")], hold: true });
    const t = ask("forever");
    await settle(t);
    expect(signals[0]).toBe("SIGTERM");
    expect(msgs(t).some((m) => m.startsWith("system/note: Claude was stopped after"))).toBe(true);
    expect(inbox.view(t).status).toBe("stopped");
  });

  it("shutdown sends SIGTERM and marks the run interrupted", async () => {
    scripts.push({ lines: [init("s1")], hold: true });
    const t = ask("job");
    runner.kick(t);
    await until(() => inbox.view(t).status === "working");
    await runner.shutdown();
    expect(signals).toEqual(["SIGTERM"]);
    expect(outcomes(t)).toEqual(["interrupted"]);
    expect(msgs(t).at(-1)).toContain("daemon stopped");
  });

  it("stop while the CLI is being resolved ends the run without spawning", async () => {
    let release!: (bin: string) => void;
    runner = new Runner({
      store, inbox, bus: createBus<BusTopics>(), clock: systemClock, adapters: { "claude-code": claudeAdapter, antigravity: claudeAdapter },
      resolveBin: () => new Promise((r) => (release = r)), url: () => "ws://x", mcpCommand: { command: "n", args: [] }, spawner,
    });
    const t = ask("go");
    runner.kick(t);
    await until(() => release !== undefined);
    runner.stop(t);
    release("/bin/claude");
    await runner.idle();
    expect(calls).toHaveLength(0);
    expect(outcomes(t)).toEqual(["stopped"]);
    expect(inbox.view(t).status).toBe("stopped");
    expect(store.listTokens()).toEqual([]);
  });

  it("shutdown during adapter setup ends the run as interrupted without spawning", async () => {
    let release!: () => void;
    runner = new Runner({
      store, inbox, bus: createBus<BusTopics>(), clock: systemClock,
      adapters: { "claude-code": { ...claudeAdapter, prepare: () => new Promise<void>((r) => (release = r)) }, antigravity: claudeAdapter },
      resolveBin: async () => "/bin/claude", url: () => "ws://x", mcpCommand: { command: "n", args: [] }, spawner,
    });
    const t = ask("go");
    runner.kick(t);
    await until(() => release !== undefined);
    const down = runner.shutdown();
    release();
    await down;
    expect(calls).toHaveLength(0);
    expect(outcomes(t)).toEqual(["interrupted"]);
    expect(inbox.view(t).status).toBe("failed");
    expect(msgs(t).at(-1)).toContain("daemon stopped");
    expect(store.listTokens().every((x) => x.revoked_at !== null)).toBe(true);
  });

  it("shutdown ends a queued run as interrupted, with a note and status failed", async () => {
    runner = make({ maxRuns: 1 });
    scripts.push({ lines: [init("a")], hold: true });
    const a = ask("a");
    const b = ask("b");
    runner.kick(a);
    runner.kick(b);
    await until(() => inbox.view(a).status === "working");
    await runner.shutdown();
    expect(outcomes(b)).toEqual(["interrupted"]);
    expect(inbox.view(b).status).toBe("failed");
    expect(msgs(b).at(-1)).toContain("daemon stopped");
    expect(calls).toHaveLength(1);
  });

  it("stop on a queued run sets status stopped", async () => {
    runner = make({ maxRuns: 1 });
    scripts.push({ lines: [init("a")], hold: true });
    const a = ask("a");
    const b = ask("b");
    runner.kick(a);
    runner.kick(b);
    await until(() => inbox.view(a).status === "working");
    runner.stop(b);
    expect(outcomes(b)).toEqual(["stopped"]);
    expect(inbox.view(b).status).toBe("stopped");
    runner.stop(a);
    await runner.idle();
  });
});

describe("recovery", () => {
  it("at start, runs left running or queued become interrupted with a note, and their tokens are revoked", () => {
    const t = ask("job");
    const run = inbox.createRun(t, "claude-code");
    store.addToken("h-1", `agent:${run.id}`);
    inbox.startRun(run.id, { pid: 99, tokenHash: "h-1", logPath: "/x" });
    inbox.setStatus(t, "working");
    const q = ask("queued job");
    inbox.createRun(q, "claude-code");
    inbox.setStatus(q, "queued");
    runner.recover();
    expect(outcomes(t)).toEqual(["interrupted"]);
    expect(inbox.view(t).status).toBe("failed");
    expect(msgs(t).at(-1)).toContain("daemon restarted");
    expect(store.isTokenValid("h-1")).toBe(false);
    expect(outcomes(q)).toEqual(["interrupted"]);
    expect(inbox.runningRuns()).toEqual([]);
  });

  it("a token issued before the run started is stored, so a restart in that window revokes it and removes mcp.json", async () => {
    let release!: () => void;
    const before = new Runner({
      store, inbox, bus: createBus<BusTopics>(), clock: systemClock,
      adapters: { "claude-code": { ...claudeAdapter, prepare: () => new Promise<void>((r) => (release = r)) }, antigravity: claudeAdapter },
      resolveBin: async () => "/bin/claude", url: () => "ws://x", mcpCommand: { command: "n", args: [] }, spawner,
    });
    const t = ask("go");
    before.kick(t);
    await until(() => release !== undefined);
    const run = inbox.runsOf(t)[0]!;
    const hash = inbox.run(run.id)!.token_hash;
    expect(hash).not.toBeNull();
    expect(store.isTokenValid(hash!)).toBe(true);
    const cfg = join(store.dataDir, "runs", run.id, "mcp.json");
    expect(existsSync(cfg)).toBe(true);
    // The daemon "dies" here; the next start recovers.
    runner.recover();
    expect(store.isTokenValid(hash!)).toBe(false);
    expect(existsSync(cfg)).toBe(false);
    expect(outcomes(t)).toEqual(["interrupted"]);
    release();
    await before.idle();
  });

  it("kills the orphaned agent of a run if it is still alive and started with the run, and leaves other processes", async () => {
    const { spawn } = await import("node:child_process");
    const ours = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      const t = ask("job");
      const run = inbox.createRun(t, "claude-code");
      inbox.startRun(run.id, { pid: ours.pid!, tokenHash: "h-2", logPath: "/x" });
      const t2 = ask("old job");
      const run2 = inbox.createRun(t2, "claude-code");
      inbox.startRun(run2.id, { pid: other.pid!, tokenHash: "h-3", logPath: "/x" });
      // Its pid was recorded an hour before this process started: a reused pid, not ours.
      store.db.prepare("UPDATE runs SET started_at = ? WHERE id = ?").run(new Date(Date.now() - HOUR_MS).toISOString(), run2.id);
      const gone = new Promise((r) => ours.once("exit", r));
      runner.recover();
      await gone;
      expect(ours.signalCode).not.toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      expect(other.exitCode === null && other.signalCode === null).toBe(true);
    } finally {
      ours.kill("SIGKILL");
      other.kill("SIGKILL");
    }
  });
});
const HOUR_MS = 3_600_000;

describe("setup errors", () => {
  it("an agent whose CLI is not installed gets a note", async () => {
    runner = new Runner({
      store, inbox, bus: createBus<BusTopics>(), clock: systemClock, adapters: { "claude-code": claudeAdapter, antigravity: claudeAdapter },
      resolveBin: async () => undefined, url: () => "ws://x", mcpCommand: { command: "n", args: [] }, spawner,
    });
    const t = ask("go");
    await settle(t);
    expect(msgs(t)[1]).toContain("not installed");
    expect(inbox.view(t).status).toBe("failed");
    expect(calls).toHaveLength(0);
  });

  it("a failing adapter setup becomes a note, and the token is revoked", async () => {
    runner = new Runner({
      store, inbox, bus: createBus<BusTopics>(), clock: systemClock,
      adapters: { "claude-code": { ...claudeAdapter, prepare: async () => { throw new Error("could not register"); } }, antigravity: claudeAdapter },
      resolveBin: async () => "/bin/claude", url: () => "ws://x", mcpCommand: { command: "n", args: [] }, spawner,
    });
    const t = ask("go");
    await settle(t);
    expect(msgs(t)[1]).toBe("system/note: Claude could not start: could not register");
    expect(calls).toHaveLength(0);
    expect(store.listTokens().every((x) => x.revoked_at !== null)).toBe(true);
  });
});

describe("live activity", () => {
  const toolLine = (name: string, file: string) =>
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input: { file_path: join(dir, file) } }] } });

  function setupHarness(clockNow: () => number) {
    const clock = { now: () => new Date(clockNow()) };
    const bus = createBus<BusTopics>();
    const threadFrames: { status: string; activity?: { text: string; at: string } }[] = [];
    bus.on("state", (f) => {
      if (f.entity === "thread") threadFrames.push(f.value as { status: string; activity?: { text: string; at: string } });
    });
    const localInbox = new InboxStore(store, clock, bus);
    let sendLine!: (l: string) => void;
    let finishProc!: (code?: number | null, signal?: NodeJS.Signals | null) => void;
    const localSpawner: Spawner = (_inv, o) => {
      sendLine = o.onLine;
      return {
        pid: 4242,
        kill(sig) { finishProc(null, sig); },
        exited: new Promise<ProcessExit>((r) => { finishProc = (code = 0, signal = null) => r({ code, signal }); }),
      };
    };
    const r = new Runner({
      store, inbox: localInbox, bus, clock,
      adapters: { "claude-code": claudeAdapter, antigravity: claudeAdapter },
      resolveBin: async () => "/bin/claude", url: () => "ws://x", mcpCommand: { command: "n", args: [] }, spawner: localSpawner,
    });
    return { localInbox, r, threadFrames, getSendLine: () => sendLine, getFinishProc: () => finishProc };
  }

  it("throttles to at most once per second, publishes trailing activity after the window, and cancels on run end", async () => {
    let nowMs = Date.parse("2026-12-05T00:00:00.000Z");
    const h = setupHarness(() => nowMs);
    const th = h.localInbox.createThread({ workspace: "w1", agent: "claude-code", title: "check" });
    h.localInbox.addMessage({ thread: th.id, sender: "owner", kind: "ask", body: "check" });
    h.r.kick(th.id);
    await until(() => h.getSendLine() !== undefined);

    // Step 1 emits immediately; step 2 at +500ms is deferred and fires after the 1s window.
    h.getSendLine()(toolLine("Read", "a.ts"));
    expect(h.localInbox.view(th.id).activity?.text).toBe("Reading a.ts");

    nowMs += 500;
    h.getSendLine()(toolLine("Edit", "b.ts"));
    expect(h.localInbox.view(th.id).activity?.text).toBe("Reading a.ts");

    nowMs += 600;
    await until(() => h.localInbox.view(th.id).activity?.text === "Editing b.ts");
    expect(h.localInbox.view(th.id).activity?.text).toBe("Editing b.ts");

    // Step 3 inside the next window is cancelled when the run ends, so nothing is set after clearActivity.
    nowMs += 200;
    h.getSendLine()(toolLine("Read", "c.ts"));
    h.getSendLine()(result("All done."));
    h.getFinishProc()(0, null);
    await h.r.idle();
    await new Promise((r) => setTimeout(r, 900));

    expect(h.localInbox.view(th.id).status).toBe("replied");
    expect(h.localInbox.view(th.id).activity).toBeUndefined();
    expect(h.threadFrames.some((f) => f.activity?.text === "Reading c.ts")).toBe(false);
    expect(h.threadFrames.at(-1)?.activity).toBeUndefined();
  });

  it("clears activity when the run fails and when it is stopped", async () => {
    const nowMs = Date.parse("2026-12-05T00:00:00.000Z");
    const h1 = setupHarness(() => nowMs);
    const tFail = h1.localInbox.createThread({ workspace: "w1", agent: "claude-code", title: "fail" });
    h1.localInbox.addMessage({ thread: tFail.id, sender: "owner", kind: "ask", body: "fail" });
    h1.r.kick(tFail.id);
    await until(() => h1.getSendLine() !== undefined);
    h1.getSendLine()(toolLine("Read", "a.ts"));
    expect(h1.localInbox.view(tFail.id).activity?.text).toBe("Reading a.ts");
    h1.getFinishProc()(1, null);
    await h1.r.idle();
    expect(h1.localInbox.view(tFail.id).status).toBe("failed");
    expect(h1.localInbox.view(tFail.id).activity).toBeUndefined();

    const h2 = setupHarness(() => nowMs);
    const tStop = h2.localInbox.createThread({ workspace: "w1", agent: "claude-code", title: "stop" });
    h2.localInbox.addMessage({ thread: tStop.id, sender: "owner", kind: "ask", body: "stop" });
    h2.r.kick(tStop.id);
    await until(() => h2.getSendLine() !== undefined);
    h2.getSendLine()(toolLine("Edit", "b.ts"));
    expect(h2.localInbox.view(tStop.id).activity?.text).toBe("Editing b.ts");
    h2.r.stop(tStop.id);
    await h2.r.idle();
    expect(h2.localInbox.view(tStop.id).status).toBe("stopped");
    expect(h2.localInbox.view(tStop.id).activity).toBeUndefined();
  });
});

describe("owner attachments", () => {
  it("copies duplicate and colliding names uniquely into attachmentsDir, passes --add-dir, and lists them in the prompt", async () => {
    const blobs = new BlobStore(store.dataDir);
    const a1 = blobs.putBytes(Buffer.from("first"), "x.txt");
    const a2 = blobs.putBytes(Buffer.from("second"), "x.txt");
    const a3 = blobs.putBytes(Buffer.from("third"), "2-x.txt");
    const th = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "files" });
    inbox.addMessage({ thread: th.id, sender: "owner", kind: "ask", body: "check these", attachments: [a1, a2, a3] });

    let copiedContents: string[] = [];
    scripts.push({
      lines: [init("s1"), result("done")],
      onStart: (inv) => {
        const dirs = inv.args.flatMap((a, i) => (a === "--add-dir" ? [inv.args[i + 1]!] : []));
        expect(dirs).toHaveLength(2);
        const attDir = dirs[1]!;
        copiedContents = ["1-x.txt", "2-x.txt", "3-2-x.txt"].map((n) => readFileSync(join(attDir, n), "utf8"));
      },
    });
    runner.kick(th.id);
    await runner.idle();

    expect(copiedContents).toEqual(["first", "second", "third"]);
    const prompt = calls[0]!.args.at(-1)!;
    expect(prompt).toContain("Attached files:");
    expect(prompt).toContain("1-x.txt");
    expect(prompt).toContain("2-x.txt");
    expect(prompt).toContain("3-2-x.txt");
  });

  it("ends the run as failed without leaving mcp.json or a token, hides dataDir, and lets a later plain reply succeed", async () => {
    const badSha = "a".repeat(64);
    const badDir = join(store.dataDir, "inbox-blobs", "aa", badSha);
    mkdirSync(badDir, { recursive: true });
    const th2 = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "bad2" });
    inbox.addMessage({
      thread: th2.id, sender: "owner", kind: "ask", body: "hi",
      attachments: [{ sha256: badSha, name: "dir.txt", mime: "text/plain", bytes: 1 }],
    });

    runner.kick(th2.id);
    await runner.idle();

    expect(inbox.view(th2.id).status).toBe("failed");
    const msgs = inbox.messages(th2.id);
    const note = msgs.find((m) => m.sender === "system");
    expect(note).toBeDefined();
    expect(note!.body).toContain("dir.txt");
    expect(note!.body).not.toContain(store.dataDir);
    const runs = inbox.runsOf(th2.id);
    expect(runs[0]!.state).toBe("ended");
    expect(runs[0]!.outcome).toBe("failed");
    expect(runs[0]!.token_hash).toBeNull();
    expect(existsSync(join(store.dataDir, "runs", runs[0]!.id, "mcp.json"))).toBe(false);

    // A later plain reply in the same thread must not re-fail on the bad attachment.
    inbox.addMessage({ thread: th2.id, sender: "owner", kind: "ask", body: "plain follow-up" });
    scripts.push({ lines: [init("s2"), result("recovered")] });
    runner.kick(th2.id);
    await runner.idle();
    expect(inbox.view(th2.id).status).toBe("replied");
    expect(inbox.messages(th2.id).at(-1)?.body).toBe("recovered");
  });

  it("caps a 255-character attachment name so the 1- prefix fits within 255 bytes and keeps the extension", async () => {
    const blobs = new BlobStore(store.dataDir);
    const longName = "a".repeat(251) + ".txt";
    expect(longName.length).toBe(255);
    const att = blobs.putBytes(Buffer.from("long"), longName);
    const th = inbox.createThread({ workspace: "w1", agent: "claude-code", title: "long" });
    inbox.addMessage({ thread: th.id, sender: "owner", kind: "ask", body: "check", attachments: [att] });

    let copiedName = "";
    scripts.push({
      lines: [init("s3"), result("ok")],
      onStart: (inv) => {
        const dirs = inv.args.flatMap((a, i) => (a === "--add-dir" ? [inv.args[i + 1]!] : []));
        const attDir = dirs[1]!;
        const { readdirSync } = require("node:fs") as typeof import("node:fs");
        copiedName = readdirSync(attDir)[0]!;
      },
    });
    runner.kick(th.id);
    await runner.idle();

    expect(inbox.view(th.id).status).toBe("replied");
    expect(Buffer.byteLength(copiedName, "utf8")).toBeLessThanOrEqual(255);
    expect(copiedName.startsWith("1-")).toBe(true);
    expect(copiedName.endsWith(".txt")).toBe(true);
  });
});

async function until(p: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (p()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timeout");
}
