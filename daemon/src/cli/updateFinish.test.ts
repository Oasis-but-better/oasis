// `oasis update --finish` and the hand-off from updateLocked. Fake runner and temp HOME only.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.ts";
import type { CliContext } from "./context.ts";
import { restartDaemon } from "./daemonctl.ts";
import { UPDATE_FINISH_CAPABILITY, updateSelf } from "./update.ts";
import { runUpdate } from "./updateCmd.ts";
import { bad, fakeRunner, makeCtx, ok, scriptedIo, tmpRoot } from "./testkit.ts";
import type { Handler } from "./testkit.ts";

const root = tmpRoot();
const CELLAR = "/opt/homebrew/Cellar/node/25.8.1_1/bin/node";
const plist = (first: string) => `<plist><dict><key>ProgramArguments</key>\n<array>\n<string>${first}</string>\n<string>x</string></array></dict></plist>`;

function staleDaemonPlist(ctx: CliContext): string {
  mkdirSync(ctx.paths.launchAgents, { recursive: true });
  const f = ctx.paths.plist;
  writeFileSync(f, plist(CELLAR));
  return f;
}

/** A ctx whose build step leaves a main.js, with `finish` deciding what the new build's `--finish` run returns. */
function setup(finish: Handler, extra: Handler = () => undefined, capable = true) {
  const r = fakeRunner((cmd, args, opts) => {
    if (cmd === "git" && args.includes("rev-parse")) return ok("abc1234567890\n");
    if (cmd === "npm" && args[0] === "run") {
      mkdirSync(join(opts.cwd!, "dist", "cli"), { recursive: true });
      writeFileSync(join(opts.cwd!, "dist", "cli", "main.js"), "");
      writeFileSync(join(opts.cwd!, "dist", "cli", "update.js"), capable ? `export const X = "${UPDATE_FINISH_CAPABILITY}";` : "export {};");
      return ok();
    }
    if (args.includes("--finish")) return finish(cmd, args, opts);
    return extra(cmd, args, opts);
  });
  const ctx = makeCtx(root.dir(), r, scriptedIo(), { nodePath: "/opt/homebrew/opt/node/bin/node" });
  const source = join(root.dir(), "clone");
  mkdirSync(source, { recursive: true });
  return { r, ctx, source };
}

const opts = (source: string, calls: { restart: number }, running = true, restartOk = true) => ({
  source,
  noFetch: true,
  isRunning: () => running,
  restart: async () => (calls.restart++, { ok: restartOk, message: restartOk ? "started" : "old restart failed" }),
});

describe("oasis update --finish", () => {
  it("heals plists, restarts with --restart and ends with a marker", async () => {
    const r = fakeRunner();
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io, { nodePath: "/opt/homebrew/opt/node/bin/node", sleep: async () => {} });
    const f = staleDaemonPlist(ctx);
    // restartDaemon cannot really start here (no daemon); the marker must say failed and exit 1.
    const code = await runUpdate(ctx, parseArgs(["update", "--finish", "--restart"]));
    expect(readFileSync(f, "utf8")).toContain("/opt/homebrew/opt/node/bin/node");
    expect(io.out.some((l) => l.startsWith("job: repointed com.oasis.daemon: node"))).toBe(true);
    expect(io.out.at(-1)).toMatch(/^finish: failed /);
    expect(code).toBe(1);
    expect(r.lines().some((l) => /^(brew|claude|agy|git)\b/.test(l))).toBe(false);
  });

  it("without --restart it only heals and says ok", async () => {
    const r = fakeRunner();
    const io = scriptedIo();
    const ctx = makeCtx(root.dir(), r, io, { nodePath: "/opt/homebrew/opt/node/bin/node" });
    staleDaemonPlist(ctx);
    expect(await runUpdate(ctx, parseArgs(["update", "--finish"]))).toBe(0);
    expect(io.out.at(-1)).toMatch(/^finish: ok 1 job healed/);
  });
});

describe("updateLocked hand-off", () => {
  it("runs the new build's --finish --restart and reports its job lines", async () => {
    const { r, ctx, source } = setup(() => ok("job: repointed com.oasis.daemon: node a -> b\nfinish: ok started (pid 5)\n"));
    const calls = { restart: 0 };
    const res = await updateSelf(ctx, opts(source, calls));
    const fin = r.calls.find((c) => c.args.includes("--finish"))!;
    expect(fin.cmd).toBe("/opt/homebrew/opt/node/bin/node");
    expect(fin.args.slice(1)).toEqual(["update", "--finish", "--restart"]);
    expect(fin.args[0]).toMatch(/slots\/[ab]\/daemon\/dist\/cli\/main\.js$/);
    expect(fin.opts.env).toBe(ctx.env);
    expect(fin.opts.cwd).toBe(join(fin.args[0]!, "..", "..", ".."));
    expect(fin.opts.timeoutMs).toBeGreaterThan(60_000);
    expect(res.ok).toBe(true);
    expect(res.message).toContain("and restarted");
    expect(res.message).toContain("job: repointed com.oasis.daemon: node a -> b");
    expect(calls.restart).toBe(0);
  });

  it("omits --restart when the daemon was not running", async () => {
    const { r, ctx, source } = setup(() => ok("finish: ok jobs healed\n"));
    const calls = { restart: 0 };
    const res = await updateSelf(ctx, opts(source, calls, false));
    expect(r.calls.find((c) => c.args.includes("--finish"))!.args.slice(1)).toEqual(["update", "--finish"]);
    expect(res.message).toContain("daemon was not running");
  });

  it("an older target (no capability string in dist) is never run with --finish; the in-process restart is used", async () => {
    const { r, ctx, source } = setup(() => ok("finish: ok x\n"), () => undefined, false);
    const calls = { restart: 0 };
    const res = await updateSelf(ctx, opts(source, calls));
    expect(r.calls.some((c) => c.args.includes("--finish"))).toBe(false);
    expect(calls.restart).toBe(1);
    expect(res.ok).toBe(true);
    expect(res.message).toContain("and restarted");
  });

  it("finds the marker amid other output", async () => {
    const { ctx, source } = setup(() => ({ code: 0, stdout: "noise\njob: repointed a\nmore noise\nfinish: ok started\ntrailing\n", stderr: "warn" }));
    const res = await updateSelf(ctx, opts(source, { restart: 0 }));
    expect(res.ok).toBe(true);
    expect(res.message).toContain("job: repointed a");
  });

  it("a capable target that times out or crashes without a marker is a failure and rolls back", async () => {
    const { ctx, source } = setup(() => ({ code: 124, stdout: "partial out", stderr: "timed out" }));
    const calls = { restart: 0 };
    const res = await updateSelf(ctx, opts(source, calls));
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    expect(res.message).toContain("finish gave no result (exit 124)");
    expect(res.message).toContain("timed out");
    expect(calls.restart).toBe(1);
  });

  it("passes the scheduled job's XPC_SERVICE_NAME to the child", async () => {
    const { r, ctx, source } = setup(() => ok("finish: ok x\n"));
    ctx.env.XPC_SERVICE_NAME = "dev.oasis.update";
    await updateSelf(ctx, opts(source, { restart: 0 }));
    expect(r.calls.find((c) => c.args.includes("--finish"))!.opts.env?.XPC_SERVICE_NAME).toBe("dev.oasis.update");
  });

  it("a failed finish rolls back, healing plists before the old restart", async () => {
    const { ctx, source } = setup(() => bad("", 1) && { code: 1, stdout: "finish: failed did not start; launchd last exit code 78\n", stderr: "" });
    staleDaemonPlist(ctx);
    const order: string[] = [];
    const calls = { restart: 0 };
    const o = opts(source, calls);
    o.restart = async () => (order.push(readFileSync(ctx.paths.plist, "utf8").includes("/opt/homebrew/opt/node/bin/node") ? "healed-first" : "stale"), { ok: true, message: "started" });
    const res = await updateSelf(ctx, o);
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    expect(res.message).toContain("launchd last exit code 78");
    expect(order).toEqual(["healed-first"]);
  });
});

describe("restart failure text", () => {
  it("includes launchd's last exit code and a gone node path", async () => {
    const r = fakeRunner((cmd, a) => (cmd === "launchctl" && a[0] === "print" ? ok("state = spawn scheduled\n\tlast exit code = 78\n") : undefined));
    const ctx = makeCtx(root.dir(), r, scriptedIo(), { nodePath: "/opt/homebrew/opt/node/bin/node" });
    staleDaemonPlist(ctx);
    const res = await restartDaemon(ctx);
    expect(res.ok).toBe(false);
    expect(r.lines()).toContain("launchctl print gui/501/com.oasis.daemon");
    expect(res.message).toContain("launchd last exit code 78");
    expect(res.message).toContain(`the node path ${CELLAR} is gone`);
  });
});
