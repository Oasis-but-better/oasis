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
import { runEnv, runProfile } from "./env.ts";
import { isSetUp, runOnboarding } from "./onboarding.ts";
import { pairCode, pairList, pairRevoke } from "./pair.ts";
import { resolvePaths } from "./paths.ts";
import { realRunner } from "./runner.ts";
import { updateDaemon } from "./update.ts";

export const HELP = `oasis: the Oasis daemon

  oasis                      terminal UI: setup on a new Mac, then chat, workspaces, tasks, settings, logs
                             (without a terminal: set up or show status)
  oasis setup                run the setup again
  oasis start [--foreground] start the daemon (detached by default)
  oasis stop | restart | status
  oasis logs [--session <id>] [--follow] [-n <lines>]   session log as JSONL
  oasis pair [--list] [--revoke <id>]   pairing code, paired devices
  oasis update [--ref <git-ref>] [--no-fetch]   build the new version into the idle slot, swap, restart
  oasis autostart on|off     launchd agent: start at login, restart after a crash
  oasis env list|set|remove|approve <workspace> ...   workspace environment values and approvals
  oasis run <profile> [--repo <repo>] [--stop] [--setup]   run an approved profile with its values
  oasis usage | browser      not built yet
`;

interface Args {
  positional: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set(["--session", "--revoke", "--ref", "-n", "--repo", "--workspace"]);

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
  const [cmd, sub] = args.positional;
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
      const session = flagStr(args, "--session");
      await runLogs(ctx, {
        ...(session ? { session } : {}),
        follow: args.flags.has("--follow") || args.flags.has("-f"),
        ...(n !== undefined ? { tail: Number(n) } : {}),
      });
      return 0;
    }
    case "pair": {
      if (args.flags.has("--list")) return (pairList(ctx), 0);
      const revoke = flagStr(args, "--revoke");
      if (args.flags.has("--revoke")) return revoke ? report(pairRevoke(ctx, revoke)) : (io.say("usage: oasis pair --revoke <id>"), 1);
      pairCode(ctx);
      return 0;
    }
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
    case "env":
      return runEnv(ctx, args.positional.slice(1), args);
    case "run":
      return runProfile(ctx, args.positional.slice(1), args);
    case "usage":
    case "browser":
      io.say(`oasis ${cmd}: not built yet`);
      return 1;
    default:
      io.say(`unknown command: ${cmd}`);
      io.say(HELP);
      return 1;
  }
}

// ---- real terminal ----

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
      muted = true; // the prompt is out; hide what is typed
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

/** `0.0.0+f7e5e3d`: the package version plus the commit the daemon was built from, so the app can tell builds apart. */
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
  ctx.link = async (taskToken) => {
    const { DaemonClient } = await import("../tui/client.ts");
    const { connectLocal, daemonUrl } = await import("../tui/localPair.ts");
    // A task token, even a bad one, never falls back to the device token or local pairing.
    if (taskToken !== undefined) {
      if (!taskToken.trim()) throw new Error("OASIS_TASK_TOKEN is empty");
      const port = Number(ctx.env.OASIS_PORT) || undefined;
      const url = port ? `ws://127.0.0.1:${port}` : daemonUrl(ctx);
      const c = new DaemonClient({ url, token: taskToken, appVersion: ctx.version, noSnapshot: true });
      await c.connect();
      return c;
    }
    return connectLocal(ctx);
  };
  ctx.readStdin = async () => {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };
  // Ink and React load only when the terminal UI opens.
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
