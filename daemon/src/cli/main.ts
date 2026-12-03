#!/usr/bin/env node
// The `oasis` command. `runCli` takes a context so tests drive it without touching the real machine.

import { closeSync, openSync, readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { systemClock } from "../core/clock.ts";
import type { CliContext, Io } from "./context.ts";
import { daemonRunning, restartDaemon, runDaemon, startDaemon, statusLines, stopDaemon } from "./daemonctl.ts";
import { autostartOff, autostartOn } from "./launchd.ts";
import { runLogs } from "./logs.ts";
import { isSetUp, runOnboarding } from "./onboarding.ts";
import { pairLink, pairList, pairRevoke } from "./pair.ts";
import { resolvePaths } from "./paths.ts";
import { realRunner } from "./runner.ts";
import { runTerminal } from "./terminal.ts";
import { updateDaemon } from "./update.ts";

export const HELP = `oasis: the Oasis Mac & workspace manager

  oasis                      terminal UI: setup on a new Mac, then workspaces & settings
                             (without a terminal: set up or show status)
  oasis setup                run the setup again
  oasis start [--foreground] start the daemon (detached by default)
  oasis stop | restart | status
  oasis logs [--follow] [-n <lines>]   daemon log output
  oasis pair [--list] [--revoke <id>]   Tailscale QR link, paired devices
  oasis terminal on|off|list            iPhone terminal on this Mac (off by default)
  oasis terminal approve|revoke <device>
  oasis update [--ref <git-ref>] [--no-fetch]   build the new version into the idle slot, swap, restart
  oasis autostart on|off     launchd agent: start at login, restart after a crash
  oasis mcp-mail             MCP server for agents over stdio (the daemon starts it for each run)
`;

interface Args {
  positional: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(["--revoke", "--ref", "-n"]);

export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("-") && a.length > 1) {
      if (VALUE_FLAGS.has(a)) flags.set(a, argv[++i] ?? "");
      else flags.set(a, true);
    } else positional.push(a);
  }
  return { positional, flags };
}

const flagStr = (a: Args, name: string) => {
  const v = a.flags.get(name);
  return typeof v === "string" && v !== "" ? v : undefined;
};

export async function runCli(argv: readonly string[], ctx: CliContext): Promise<number> {
  const args = parseArgs(argv);
  const [cmd, sub, arg] = args.positional;
  const { io } = ctx;
  const report = (r: { ok: boolean; message: string }) => {
    io.say(r.message);
    return r.ok ? 0 : 1;
  };

  if (args.flags.has("--version") || cmd === "version") {
    io.say(ctx.version);
    return 0;
  }
  if (args.flags.has("--help") || args.flags.has("-h") || cmd === "help") {
    io.say(HELP);
    return 0;
  }

  switch (cmd) {
    case undefined:
      if (ctx.tui) return ctx.tui();
      if (!isSetUp(ctx)) return (await runOnboarding(ctx)) ? 0 : 1;
      for (const l of statusLines(ctx)) io.say(l);
      return 0;
    case "setup":
      if (ctx.tui) return ctx.tui("setup");
      return (await runOnboarding(ctx)) ? 0 : 1;
    case "start":
      if (args.flags.has("--foreground")) {
        await runDaemon(ctx);
        return 0;
      }
      return report(await startDaemon(ctx));
    case "stop":
      return report(await stopDaemon(ctx));
    case "restart":
      return report(await restartDaemon(ctx));
    case "status":
      for (const l of statusLines(ctx)) io.say(l);
      return 0;
    case "logs": {
      const n = flagStr(args, "-n");
      await runLogs(ctx, {
        follow: args.flags.has("--follow") || args.flags.has("-f"),
        ...(n !== undefined ? { tail: Number(n) } : {}),
      });
      return 0;
    }
    case "pair": {
      if (args.flags.has("--list")) return (pairList(ctx), 0);
      const revoke = flagStr(args, "--revoke");
      if (args.flags.has("--revoke")) return revoke ? report(pairRevoke(ctx, revoke)) : (io.say("usage: oasis pair --revoke <id>"), 1);
      await pairLink(ctx);
      return 0;
    }
    case "terminal":
      return runTerminal(ctx, sub, arg);
    case "update": {
      const ref = flagStr(args, "--ref");
      const r = await updateDaemon(ctx, {
        ...(ref ? { ref } : {}),
        noFetch: args.flags.has("--no-fetch"),
        restart: () => restartDaemon(ctx),
        isRunning: () => daemonRunning(ctx),
      });
      return report(r);
    }
    case "autostart":
      if (sub === "on") {
        if (daemonRunning(ctx)) await stopDaemon(ctx);
        return report(await autostartOn(ctx));
      }
      if (sub === "off") return report(await autostartOff(ctx));
      io.say("usage: oasis autostart on|off");
      return 1;
    case "mcp-mail":
      // stdout belongs to the MCP protocol: no io.say here.
      return (await import("../mcp/server.ts")).runMcpMail(ctx.env);
    default:
      io.say(`unknown command: ${cmd}`);
      io.say(HELP);
      return 1;
  }
}

function terminalIo(): Io {
  let muted = false;
  const output = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  let rl: ReturnType<typeof createInterface> | undefined;
  const line = () => (rl ??= createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) }));
  const ask = (q: string) => new Promise<string>((res) => line().question(q, res));
  return {
    say: (text = "") => console.log(text),
    write: (text) => void process.stdout.write(text),
    ask,
    async askSecret(q) {
      const answer = new Promise<string>((res) => line().question(q, res));
      muted = true;
      const value = await answer;
      muted = false;
      process.stdout.write("\n");
      return value;
    },
    async confirm(q, defaultYes = true) {
      const a = (await ask(`${q} ${defaultYes ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
      return a === "" ? defaultYes : a.startsWith("y");
    },
  };
}

function buildVersion(pkg: string): string {
  try {
    const dir = fileURLToPath(new URL("../..", import.meta.url));
    const sha = execFileSync("git", ["-C", dir, "rev-parse", "--short", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim();
    return sha ? `${pkg}+${sha}` : pkg;
  } catch {
    return pkg;
  }
}

export function realContext(): CliContext {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const entry = realpathSync(fileURLToPath(import.meta.url));
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  const ctx: CliContext = {
    paths: resolvePaths(process.env),
    runner: realRunner,
    io: terminalIo(),
    env: process.env,
    clock: systemClock,
    uid: process.getuid?.() ?? 501,
    nodePath: process.execPath,
    entry,
    version: buildVersion(pkg.version),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    spawnDetached(cmd, args, logFile, env) {
      const fd = openSync(logFile, "a");
      const child = spawn(cmd, args, { detached: true, stdio: ["ignore", fd, fd], env });
      child.unref();
      closeSync(fd);
      return child.pid ?? 0;
    },
  };
  if (interactive) ctx.tui = async (screen) => (await import("../tui/run.tsx")).runTui(ctx, screen);
  return ctx;
}

const invoked = process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (invoked) {
  const ctx = realContext();
  runCli(process.argv.slice(2), ctx).then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`oasis: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
