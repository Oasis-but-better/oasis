// CLI tests. Every program runs through a fake Runner and every path sits under a temp dir:
// no real launchctl, security, tailscale, git or npm, and nothing touches the real home.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../core/clock.ts";
import { consumePairCode } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { agyUsageOk, blockingFailures, checkNode, runChecks } from "./checks.ts";
import type { CliContext, Io } from "./context.ts";
import { hasKey, setKey } from "./keychain.ts";
import { autostartOff, autostartOn, plistContent } from "./launchd.ts";
import { machineHost } from "./daemonctl.ts";
import { runLogs } from "./logs.ts";
import { runCli } from "./main.ts";
import { isSetUp, runOnboarding } from "./onboarding.ts";
import { pairCode, pairList, pairRevoke } from "./pair.ts";
import { LAUNCHD_LABEL, resolvePaths } from "./paths.ts";
import type { RunOptions, RunResult, Runner } from "./runner.ts";
import { liveSlot, readState } from "./slots.ts";
import { updateDaemon } from "./update.ts";

// ---- helpers ----

type Handler = (cmd: string, args: readonly string[], opts: RunOptions) => RunResult | undefined;
const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = "failed", code = 1): RunResult => ({ code, stdout: "", stderr });
const absent: RunResult = { code: 127, stdout: "", stderr: "not found", notFound: true };

interface Call { cmd: string; args: readonly string[]; input?: string }

function fakeRunner(handler: Handler): Runner & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async run(cmd, args, opts = {}) {
      calls.push({ cmd, args, ...(opts.input !== undefined ? { input: opts.input } : {}) });
      return handler(cmd, args, opts) ?? ok();
    },
  };
}

/** A Mac with everything installed and logged in. */
const healthyMac: Handler = (cmd, args) => {
  if (cmd === "tailscale") {
    return ok(JSON.stringify({
      BackendState: "Running",
      Self: { UserID: 1, HostName: "Mac-mini", DNSName: "mac-mini.tail1.ts.net.", TailscaleIPs: ["100.1.1.1"] },
      User: { "1": { LoginName: "me@example.com" } },
    }));
  }
  if (cmd === "security" && args[0] === "find-generic-password") return bad("not found", 44);
  return undefined;
};

/** healthyMac with a working Keychain: `security -i` stores, find-generic-password finds. */
function keychainMac(): Handler {
  const stored = new Set<string>();
  return (cmd, args, opts) => {
    if (cmd === "security" && args[0] === "-i") {
      const m = /-a "([^"]+)"/.exec(opts.input ?? "");
      if (m) stored.add(m[1]!);
      return ok();
    }
    if (cmd === "security" && args[0] === "find-generic-password") return stored.has(args[args.indexOf("-a") + 1]!) ? ok() : bad("not found", 44);
    return healthyMac(cmd, args, opts);
  };
}

function scriptedIo(answers: { secrets?: string[]; confirms?: boolean[] } = {}): Io & { out: string[] } {
  const out: string[] = [];
  const secrets = [...(answers.secrets ?? [])];
  const confirms = [...(answers.confirms ?? [])];
  return {
    out,
    say: (l = "") => void out.push(l),
    ask: async () => "",
    askSecret: async () => secrets.shift() ?? "",
    confirm: async () => confirms.shift() ?? false,
  };
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "oasis-cli-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function makeCtx(runner: Runner, io: Io = scriptedIo(), over: Partial<CliContext> = {}): CliContext {
  const env = { OASIS_HOME: join(root, "oasis"), OASIS_USER_HOME: join(root, "user"), PATH: "/usr/bin:/bin" };
  return {
    paths: resolvePaths(env),
    runner,
    io,
    env,
    clock: fixedClock(),
    uid: 501,
    nodePath: "/usr/local/bin/node",
    entry: join(root, "repo", "daemon", "dist", "cli", "main.js"),
    version: "0.0.0",
    sleep: async () => {},
    spawnDetached: () => {
      throw new Error("tests never spawn a real daemon");
    },
    ...over,
  };
}

// ---- paths ----

describe("paths", () => {
  it("roots everything under OASIS_HOME and never the real home", () => {
    const p = resolvePaths({ OASIS_HOME: "/x/oasis" });
    for (const v of [p.root, p.data, p.logs, p.workspaces, p.plist, p.binDir, p.app.current]) expect(v.startsWith("/x/oasis")).toBe(true);
  });
});

// ---- checks ----

describe("onboarding checks", () => {
  it("passes on a healthy Mac", async () => {
    const res = await runChecks(fakeRunner(healthyMac), "v25.8.1");
    expect(blockingFailures(res)).toEqual([]);
    expect(res.find((r) => r.id === "claude")?.status).toBe("ok");
    expect(res.find((r) => r.id === "tailscale")?.status).toBe("ok");
    expect(res.find((r) => r.id === "docker")?.status).toBe("ok");
  });

  it("blocks on old Node and on a missing git", async () => {
    expect(checkNode("v22.1.0").status).toBe("missing");
    const res = await runChecks(fakeRunner((c) => (c === "git" ? absent : undefined)), "v25.0.0");
    expect(blockingFailures(res).map((r) => r.id)).toEqual(["git"]);
  });

  it("separates not installed, not logged in, and not signed in", async () => {
    const runner = fakeRunner((cmd, args) => {
      if (cmd === "gh" && args[0] === "auth") return bad();
      if (cmd === "tailscale") return ok(JSON.stringify({ BackendState: "NeedsLogin" }));
      if (cmd === "claude" && args[0] === "auth") return bad();
      if (cmd === "codex") return absent;
      if (cmd === "docker") return absent;
      return undefined;
    });
    const by = Object.fromEntries((await runChecks(runner, "v25.0.0")).map((r) => [r.id, r]));
    expect(by.gh?.status).toBe("warn");
    expect(by.tailscale?.status).toBe("warn");
    expect(by.claude?.status).toBe("warn");
    expect(by.codex?.status).toBe("missing");
    expect(by.docker?.status).toBe("missing");
    expect(by.docker?.required).toBe(false);
    expect(by.agy?.status).toBe("warn");
  });

  it("reads Antigravity sign-in from /usage", async () => {
    const usage = JSON.stringify({ status: "SUCCESS", response: "Gemini Models\tWeekly Limit Remaining\t100%\t2026-11-28T13:41:57Z\n" });
    const runner = fakeRunner((cmd, args) => (cmd === "agy" && args[0] === "-p" ? ok(usage) : undefined));
    const by = Object.fromEntries((await runChecks(runner, "v25.0.0")).map((r) => [r.id, r]));
    expect(by.agy?.status).toBe("ok");
    expect(agyUsageOk("not json")).toBe(false);
    expect(agyUsageOk(JSON.stringify({ status: "ERROR", response: "" }))).toBe(false);
  });

  it("falls back to the Tailscale app binary", async () => {
    const runner = fakeRunner((cmd) => {
      if (cmd === "tailscale") return absent;
      if (cmd.endsWith("/Tailscale")) return ok(JSON.stringify({ BackendState: "Running" }));
      return undefined;
    });
    expect((await runChecks(runner, "v25.0.0")).find((r) => r.id === "tailscale")?.status).toBe("ok");
  });
});

// ---- keychain ----

describe("keychain", () => {
  it("writes the key on stdin, never in arguments, and probes without -w", async () => {
    const runner = fakeRunner(() => ok());
    expect(await setKey(runner, "deepseek", 'sk-"secret"\\value')).toBe(true);
    const call = runner.calls[0]!;
    expect(call.args).toEqual(["-i"]);
    expect(call.args.join(" ")).not.toContain("secret");
    expect(call.input).toContain('-w "sk-\\"secret\\"\\\\value"');
    await hasKey(runner, "deepseek");
    const probe = runner.calls[1]!.args;
    expect(probe).not.toContain("-w");
    expect(probe).not.toContain("-g");
  });

  it("reports failure when security exits 0 but stored nothing", async () => {
    const runner = fakeRunner(() => bad("not found", 44)); // `security -i` ok? no: every call fails the probe
    const liar = fakeRunner((_c, args) => (args[0] === "-i" ? ok() : bad("not found", 44)));
    expect(await setKey(liar, "deepseek", "v")).toBe(false);
    expect(await setKey(runner, "deepseek", "v")).toBe(false);
    const stderrLiar = fakeRunner((_c, args) => (args[0] === "-i" ? { code: 0, stdout: "", stderr: "SecKeychainItemCreate failed" } : ok()));
    expect(await setKey(stderrLiar, "deepseek", "v")).toBe(false);
    const honest = fakeRunner(() => ok());
    expect(await setKey(honest, "deepseek", "v")).toBe(true);
  });

  it("refuses a multi-line value", async () => {
    expect(await setKey(fakeRunner(() => ok()), "x", "a\nb")).toBe(false);
  });
});

// ---- onboarding ----

describe("onboarding", () => {
  it("runs end to end, never prints a key, writes folders, plist and setup marker", async () => {
    const runner = fakeRunner(keychainMac());
    const io = scriptedIo({ secrets: ["sk-test-SECRET-123", ""], confirms: [true] });
    const ctx = makeCtx(runner, io);
    expect(isSetUp(ctx)).toBe(false);
    expect(await runOnboarding(ctx)).toBe(true);
    expect(isSetUp(ctx)).toBe(true);
    for (const d of [ctx.paths.root, ctx.paths.data, ctx.paths.logs, ctx.paths.workspaces]) expect(existsSync(d)).toBe(true);
    expect(existsSync(ctx.paths.plist)).toBe(true);
    const joined = io.out.join("\n");
    expect(joined).not.toContain("SECRET");
    expect(joined).toContain("This Mac on your tailnet: mac-mini.");
    expect(joined).not.toContain("Pairing code");
    expect(joined).toContain("deepseek: saved to Keychain");
    expect(joined).toContain("groq: skipped");
    const keychainWrite = runner.calls.find((c) => c.cmd === "security" && c.args[0] === "-i");
    expect(keychainWrite?.input).toContain("sk-test-SECRET-123");
    expect(runner.calls.some((c) => c.cmd === "launchctl" && c.args[0] === "bootstrap")).toBe(true);
  });

  it("asks to check again while Tailscale is not running", async () => {
    const off: Handler = (cmd, args, opts) => (cmd === "tailscale" ? ok(JSON.stringify({ BackendState: "NeedsLogin" })) : healthyMac(cmd, args, opts));
    const io = scriptedIo({ secrets: ["", ""], confirms: [true, true, false] });
    const ctx = makeCtx(fakeRunner(off), io, { spawnDetached: () => 1 });
    expect(await runOnboarding(ctx)).toBe(true);
    const joined = io.out.join("\n");
    expect(joined).toContain("Open Tailscale and sign in");
    expect(joined).not.toContain("Pairing code");
  });

  it("stops before touching anything when a required tool is missing", async () => {
    const ctx = makeCtx(fakeRunner((c) => (c === "git" ? absent : healthyMac(c, [], {}))));
    expect(await runOnboarding(ctx)).toBe(false);
    expect(existsSync(ctx.paths.root)).toBe(false);
    expect(isSetUp(ctx)).toBe(false);
  });

  it("bare `oasis` runs setup first, then shows status", async () => {
    const io = scriptedIo({ secrets: ["", ""], confirms: [false, false] });
    // Not set up: the declined autostart calls startDaemon, which would spawn; give it a spawn that records.
    const ctx = makeCtx(fakeRunner(healthyMac), io, { spawnDetached: () => 1 });
    expect(await runCli([], ctx)).toBe(0);
    expect(isSetUp(ctx)).toBe(true);
    io.out.length = 0;
    expect(await runCli([], ctx)).toBe(0);
    expect(io.out.join("\n")).toContain("daemon");
    expect(io.out.join("\n")).toContain("autostart  off");
  });
});

// ---- launchd ----

describe("launchd plist", () => {
  const spec = { nodePath: "/usr/local/bin/node", entry: "/o/app/current/daemon/dist/cli/main.js", logFile: "/o/logs/daemon.log", env: { PATH: "/a&b:/bin" } };

  it("has label, program arguments, keep-alive and escaped env", () => {
    const x = plistContent(spec);
    expect(x).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(x).toMatch(/<array>\s*<string>\/usr\/local\/bin\/node<\/string>\s*<string>\/o\/app\/current\/daemon\/dist\/cli\/main\.js<\/string>\s*<string>start<\/string>\s*<string>--foreground<\/string>\s*<\/array>/);
    expect(x).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(x).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(x).toContain("/a&amp;b:/bin");
    expect(x).toContain("<key>StandardOutPath</key>");
  });

  it("autostart on writes and bootstraps; off boots out and removes", async () => {
    const runner = fakeRunner(() => ok());
    const ctx = makeCtx(runner);
    expect((await autostartOn(ctx)).ok).toBe(true);
    const text = readFileSync(ctx.paths.plist, "utf8");
    expect(text).toContain(ctx.entry); // no `current` slot yet: falls back to this install
    expect(text).toContain(join(ctx.paths.logs, "daemon.log"));
    expect(runner.calls.at(-1)).toMatchObject({ cmd: "launchctl", args: ["bootstrap", "gui/501", ctx.paths.plist] });
    expect((await autostartOff(ctx)).ok).toBe(true);
    expect(existsSync(ctx.paths.plist)).toBe(false);
    expect(runner.calls.at(-1)).toMatchObject({ cmd: "launchctl", args: ["bootout", `gui/501/${LAUNCHD_LABEL}`] });
  });

  it("reports a failed bootstrap", async () => {
    const ctx = makeCtx(fakeRunner((_c, args) => (args[0] === "bootstrap" ? bad("Bootstrap failed: 5") : undefined)));
    const r = await autostartOn(ctx);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("Bootstrap failed");
  });
});

// ---- pair ----

describe("pair", () => {
  it("writes a code the server-side check accepts once, and lists and revokes devices", () => {
    const io = scriptedIo();
    const ctx = makeCtx(fakeRunner(() => ok()), io);
    const { code } = pairCode(ctx);
    expect(code).toMatch(/^\d{6}$/);
    expect(io.out.join("\n")).toContain(code);

    const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
    expect(consumePairCode(store, code, ctx.clock)).toBe(true);
    expect(consumePairCode(store, code, ctx.clock)).toBe(false);
    store.addToken("abcdef0123456789abcdef", "Hiten's iPhone");
    store.close();

    io.out.length = 0;
    pairList(ctx);
    expect(io.out.join("\n")).toContain("abcdef012345  Hiten's iPhone");
    expect(pairRevoke(ctx, "abcdef").ok).toBe(true);
    expect(pairRevoke(ctx, "abcdef").ok).toBe(false);
    io.out.length = 0;
    pairList(ctx);
    expect(io.out.join("\n")).toContain("revoked");
  });

  it("an expired code is refused", () => {
    const ctx = makeCtx(fakeRunner(() => ok()));
    const { code } = pairCode(ctx);
    const clock = fixedClock();
    clock.advance(6 * 60_000);
    const store = new Store({ dataDir: ctx.paths.data });
    expect(consumePairCode(store, code, clock)).toBe(false);
    store.close();
  });
});

// ---- update ----

describe("update", () => {
  const COMMIT_1 = "1111111111111111111111111111111111111111";
  const COMMIT_2 = "2222222222222222222222222222222222222222";

  /** git, npm and node simulated on the filesystem. `commit` and failure switches are mutable. */
  function setup(opts: { buildFails?: boolean } = {}) {
    const sim = { commit: COMMIT_1, buildFails: opts.buildFails ?? false, versionFails: false };
    const runner = fakeRunner((cmd, args, o) => {
      if (cmd === "git") {
        const sub = args.slice(2);
        if (sub[0] === "rev-parse") return ok(sim.commit + "\n");
        if (sub[0] === "worktree" && sub[1] === "add") {
          mkdirSync(join(String(sub[3]), "daemon"), { recursive: true });
          return ok();
        }
        if (sub[0] === "worktree" && sub[1] === "remove") return ok();
        return ok();
      }
      if (cmd === "npm" && args[0] === "run") {
        if (sim.buildFails) return bad("tsc: error TS1000");
        mkdirSync(join(o.cwd!, "dist", "cli"), { recursive: true });
        writeFileSync(join(o.cwd!, "dist", "cli", "main.js"), "// build");
        return ok();
      }
      if (cmd === "/usr/local/bin/node") return sim.versionFails ? bad("boom") : ok("0.0.0");
      return undefined;
    });
    const ctx = makeCtx(runner);
    mkdirSync(join(root, "repo"), { recursive: true }); // the source clone
    return { sim, runner, ctx };
  }

  const restarts: string[] = [];
  const okRestart = async () => (restarts.push("ok"), { ok: true, message: "restarted" });

  beforeEach(() => void (restarts.length = 0));

  it("first update stages slot a and points current at it", async () => {
    const { ctx } = setup();
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(r).toMatchObject({ ok: true, outcome: "updated", slot: "a", commit: COMMIT_1 });
    expect(lstatSync(ctx.paths.app.current).isSymbolicLink()).toBe(true);
    expect(readlinkSync(ctx.paths.app.current)).toBe(join(ctx.paths.app.slots, "a"));
    expect(liveSlot(ctx.paths)).toBe("a");
    expect(readState(ctx.paths)).toMatchObject({ live: "a", commit: COMMIT_1 });
    expect(restarts).toHaveLength(1);
  });

  it("a second update builds in the idle slot and swaps to it; same commit is a no-op", async () => {
    const { ctx, sim } = setup();
    await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect((await updateDaemon(ctx, { restart: okRestart, isRunning: () => true })).outcome).toBe("current");
    sim.commit = COMMIT_2;
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(r).toMatchObject({ ok: true, slot: "b", commit: COMMIT_2 });
    expect(liveSlot(ctx.paths)).toBe("b");
    expect(readState(ctx.paths)).toMatchObject({ live: "b", previous: "a" });
  });

  it("a failed build leaves the live slot and symlink alone", async () => {
    const { ctx, sim } = setup();
    await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    sim.commit = COMMIT_2;
    sim.buildFails = true;
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("build failed");
    expect(liveSlot(ctx.paths)).toBe("a");
    expect(readState(ctx.paths).commit).toBe(COMMIT_1);
    expect(restarts).toHaveLength(1); // only the first update restarted
  });

  it("a build that does not start is not swapped in", async () => {
    const { ctx, sim } = setup();
    await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    sim.commit = COMMIT_2;
    sim.versionFails = true;
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(r.ok).toBe(false);
    expect(liveSlot(ctx.paths)).toBe("a");
  });

  it("a failed restart rolls the symlink and state back and restarts the old version", async () => {
    const { ctx, sim } = setup();
    await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    sim.commit = COMMIT_2;
    let calls = 0;
    const flaky = async () => (++calls === 1 ? { ok: false, message: "exited right after start" } : { ok: true, message: "restarted" });
    const r = await updateDaemon(ctx, { restart: flaky, isRunning: () => true });
    expect(r).toMatchObject({ ok: false, rolledBack: true });
    expect(calls).toBe(2);
    expect(liveSlot(ctx.paths)).toBe("a");
    expect(readState(ctx.paths)).toMatchObject({ live: "a", commit: COMMIT_1 });
  });

  it("a first update that fails to restart removes `current`", async () => {
    const { ctx } = setup();
    const r = await updateDaemon(ctx, { restart: async () => ({ ok: false, message: "nope" }), isRunning: () => true });
    expect(r.rolledBack).toBe(true);
    expect(existsSync(ctx.paths.app.current)).toBe(false);
  });

  it("does not restart a daemon that was not running", async () => {
    const { ctx } = setup();
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => false });
    expect(r.ok).toBe(true);
    expect(restarts).toHaveLength(0);
  });

  it("a held lock blocks a second update; a stale lock is taken over; the lock is released", async () => {
    const { ctx } = setup();
    mkdirSync(ctx.paths.app.dir, { recursive: true });
    writeFileSync(ctx.paths.app.lock, JSON.stringify({ pid: 1, at: ctx.clock.now().toISOString() }));
    const blocked = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("another update is running");
    expect(existsSync(ctx.paths.app.lock)).toBe(true); // not ours: left alone
    (ctx.clock as unknown as { advance(ms: number): void }).advance(11 * 60_000);
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(r.ok).toBe(true);
    expect(existsSync(ctx.paths.app.lock)).toBe(false);
  });

  it("a failed fetch changes nothing", async () => {
    const runner = fakeRunner((cmd, args) => (cmd === "git" && args[2] === "fetch" ? bad("no remote") : undefined));
    const ctx = makeCtx(runner);
    mkdirSync(join(root, "repo"), { recursive: true });
    const r = await updateDaemon(ctx, { restart: okRestart, isRunning: () => true });
    expect(r.ok).toBe(false);
    expect(r.message).toContain("git fetch failed");
    expect(existsSync(ctx.paths.app.slots)).toBe(false);
  });
});

// ---- logs ----

describe("logs", () => {
  const msg = (text: string) => ({ type: "user_message" as const, source: "ios", text });

  function seed(ctx: CliContext) {
    const clock = fixedClock();
    const store = new Store({ dataDir: ctx.paths.data, clock });
    store.appendEvent("agent:a", msg("one"));
    clock.advance(1000);
    store.appendEvent("worker:7", { type: "assistant_text", text: "two" });
    clock.advance(1000);
    store.appendEvent("agent:a", msg("three"));
    return store;
  }

  it("prints every session as JSONL in time order; --session filters; -n tails", async () => {
    const ctx = makeCtx(fakeRunner(() => ok()));
    seed(ctx).close();
    const lines: string[] = [];
    await runLogs(ctx, {}, (l) => lines.push(l));
    const parsed = lines.map((l) => JSON.parse(l) as { session: string; seq: number });
    expect(parsed.map((e) => `${e.session}#${e.seq}`)).toEqual(["agent:a#1", "worker:7#1", "agent:a#2"]);

    const only: string[] = [];
    await runLogs(ctx, { session: "agent:a" }, (l) => only.push(l));
    expect(only).toHaveLength(2);

    const tail: string[] = [];
    await runLogs(ctx, { tail: 1 }, (l) => tail.push(l));
    expect(tail).toHaveLength(1);
    expect(JSON.parse(tail[0]!)).toMatchObject({ session: "agent:a", seq: 2, text: "three" });
  });

  it("--follow prints new events as they arrive", async () => {
    const ctx0 = makeCtx(fakeRunner(() => ok()));
    seed(ctx0).close();
    const writer = new Store({ dataDir: ctx0.paths.data, clock: fixedClock("2026-11-21T09:00:00.000Z") });
    let polls = 0;
    const ctx = makeCtx(fakeRunner(() => ok()), scriptedIo(), {
      sleep: async () => {
        if (++polls === 1) writer.appendEvent("agent:a", msg("four"));
      },
    });
    const lines: string[] = [];
    await runLogs(ctx, { follow: true, shouldStop: () => polls >= 2 }, (l) => lines.push(l));
    writer.close();
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[3]!)).toMatchObject({ text: "four", seq: 3 });
  });
});

// ---- command routing ----

describe("runCli", () => {
  it("usage and browser are stubs", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(fakeRunner(() => ok()), io);
    expect(await runCli(["usage"], ctx)).toBe(1);
    expect(await runCli(["browser"], ctx)).toBe(1);
    expect(io.out.join("\n")).toContain("not built yet");
  });

  it("pair --revoke needs an id; unknown command fails; --version prints", async () => {
    const io = scriptedIo();
    const ctx = makeCtx(fakeRunner(() => ok()), io);
    expect(await runCli(["pair", "--revoke"], ctx)).toBe(1);
    expect(await runCli(["nope"], ctx)).toBe(1);
    expect(await runCli(["--version"], ctx)).toBe(0);
    expect(io.out).toContain("0.0.0");
  });

  it("stop with nothing running is fine and runs no launchctl without autostart", async () => {
    const runner = fakeRunner(() => ok());
    const ctx = makeCtx(runner);
    expect(await runCli(["stop"], ctx)).toBe(0);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("machine host", () => {
  it("pins the LocalHostName on first run and keeps it after the network renames the Mac", async () => {
    let name = "MacBook-Pro-1792";
    const runner = fakeRunner((cmd) => (cmd === "scutil" ? ok(`${name}\n`) : undefined));
    const ctx = makeCtx(runner);
    mkdirSync(ctx.paths.root, { recursive: true });
    expect(await machineHost(ctx)).toBe("MacBook-Pro-1792");
    name = "MacBookPro";
    expect(await machineHost(ctx)).toBe("MacBook-Pro-1792");
  });
});
