#!/usr/bin/env node
// The `oasis` command. `runCli` takes a context so tests drive it without touching the real machine.

import { closeSync, openSync, readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { systemClock } from "../core/clock.ts";
import { flagStr, parseArgs } from "./args.ts";
import { daemonRunning, restartDaemon, runDaemon, startDaemon, statusLines, stopDaemon } from "./daemonctl.ts";
import { autostartOff, autostartOn } from "./launchd.ts";
import { runLogs } from "./logs.ts";
import { pairLink, pairList, pairRevoke } from "./pair.ts";
import type { CliContext, Io } from "./context.ts";
import { runDoctor } from "./doctor.ts";
import { runEnv } from "./envCmd.ts";
import { runFactory } from "./factoryCmd.ts";
import { runHosts } from "./hostsCmd.ts";
import { runInit } from "./initCmd.ts";
import { resolvePaths } from "./paths.ts";
import { runPower } from "./power.ts";
import { COMMAND_HELP } from "./help.ts";
import { stableNodePath } from "./stableNode.ts";
import { realRunner } from "./runner.ts";
import { runSetup } from "./setup.ts";
import { runSkills } from "./skillsCmd.ts";
import { runUpdate } from "./updateCmd.ts";
import { runWorkspace } from "./workspaceCmd.ts";
import { expandPath } from "../workspace/manager.ts";

export const HELP = `oasis: one-time Mac setup, power policy, updates, skills and workspaces

  oasis                      in a terminal: the TUI (every command below, on screens)

  oasis init [--yes]         guided onboarding: check dependencies, sandbox drivers, and config
  oasis setup                install and check tools, link skills, write config, offer power and hosts
  oasis start [--foreground] start the daemon the iPhone app connects to (detached by default)
  oasis stop | restart | status
  oasis logs [--follow] [-n <lines>]   daemon log output
  oasis pair [--list] [--revoke <id>]   Tailscale QR link, paired devices
  oasis autostart on|off     launchd agent: start the daemon at login, restart after a crash
  oasis doctor               check tools, sign-ins, skills, power, launchd jobs, disk (exit 1 on a problem)
  oasis update [--ref <git-ref>] [--no-fetch]   upgrade tools, agents, skills, and Oasis itself
  oasis update --schedule on|off                daily update LaunchAgent
  oasis skills [install|--check|--uninstall] [--repo <path>]   link skills into the agents (default repo ~/skills)
  oasis workspace new <name> [--repo owner/name ...] [--create owner/name] [--public]
  oasis workspace add <path> [--name <name>] | list | remove <name> [--delete]
  oasis env [<workspace> [<repo>]] | set|unset <workspace> <repo> KEY | template <workspace> <repo>
                             env files of cloned repos: what is set, set/unset a key (value asked, never an argument), sync the template
  oasis hosts [status|enable|disable] [claude|agy]
                             serve Claude Code or Antigravity for this Mac (both when agent omitted)
  oasis power [status|set <profile>|rule ...|install|uninstall]
  oasis factory [status|start <ws> <repo>|stop <ws> <repo>|retry <id>|merge <id>]
`;

export async function runCli(argv: readonly string[], ctx: CliContext): Promise<number> {
  const args = parseArgs(argv);
  const [cmd, sub, arg] = args.positional;
  const { io } = ctx;
  const report = (r: { ok: boolean; message: string }) => (io.say(r.message), r.ok ? 0 : 1);

  if (args.flags.has("--version") || cmd === "version") {
    io.say(ctx.version);
    return 0;
  }
  if (cmd === undefined || args.flags.has("--help") || args.flags.has("-h") || cmd === "help") {
    const topic = cmd === "help" ? sub : cmd;
    io.say((topic !== undefined && COMMAND_HELP[topic]) || HELP);
    return 0;
  }

  switch (cmd) {
    case "init":
      return runInit(ctx, { yes: args.flags.has("--yes") || args.flags.has("-y") });
    case "setup":
      return (await runSetup(ctx)) ? 0 : 1;
    case "start":
      if (args.flags.has("--foreground")) return (await runDaemon(ctx), 0);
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
      await runLogs(ctx, { follow: args.flags.has("--follow") || args.flags.has("-f"), ...(n !== undefined ? { tail: Number(n) } : {}) });
      return 0;
    }
    case "pair": {
      if (args.flags.has("--list")) return (pairList(ctx), 0);
      if (args.flags.has("--revoke")) {
        const id = flagStr(args, "--revoke");
        return id ? report(pairRevoke(ctx, id)) : (io.say("usage: oasis pair --revoke <id>"), 1);
      }
      await pairLink(ctx);
      return 0;
    }
    case "autostart":
      if (sub === "on") {
        if (daemonRunning(ctx)) await stopDaemon(ctx);
        return report(await autostartOn(ctx));
      }
      if (sub === "off") return report(await autostartOff(ctx));
      io.say("usage: oasis autostart on|off");
      return 1;
    case "doctor":
      return runDoctor(ctx);
    case "update":
      return runUpdate(ctx, args);
    case "skills": {
      const repo = flagStr(args, "--repo");
      const mode = sub ?? (args.flags.has("--check") ? "--check" : args.flags.has("--uninstall") ? "--uninstall" : "install");
      return (await runSkills(ctx, { mode, ...(repo ? { repo: expandPath(repo, ctx.paths.userHome) } : {}) })).code;
    }
    case "workspace":
      return runWorkspace(ctx, args);
    case "env":
      return runEnv(ctx, args);
    case "hosts":
      return runHosts(ctx, sub, arg);
    case "power":
      return runPower(ctx, args.positional.slice(1));
    case "factory":
      return runFactory(ctx, args);
    default:
      io.say(`unknown command: ${cmd}`);
      io.say(HELP);
      return 1;
  }
}

/** `oasis` with no arguments on a terminal opens the TUI; piped, or with any argument, it is the one-off CLI. */
export const wantsTui = (argv: readonly string[], tty: boolean): boolean => argv.length === 0 && tty;

/** One value from the terminal without echo, or all of piped stdin minus one trailing newline. */
async function readSecret(question: string, closeLines: () => void): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(Buffer.from(c as Buffer));
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  }
  closeLines();
  process.stdout.write(`${question} `);
  return new Promise((resolve) => {
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const finish = () => {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return finish();
        if (ch === "\u0003") {
          stdin.setRawMode(false);
          process.stdout.write("\n");
          process.exit(130);
        }
        value = ch === "\u007f" || ch === "\b" ? value.slice(0, -1) : value + ch;
      }
    };
    stdin.on("data", onData);
  });
}

function terminalIo(): Io {
  let rl: ReturnType<typeof createInterface> | undefined;
  const ask = (q: string) => new Promise<string>((res) => (rl ??= createInterface({ input: process.stdin, output: process.stdout })).question(q, res));
  return {
    say: (text = "") => console.log(text),
    ask,
    secret: (q) => readSecret(q, () => (rl?.close(), (rl = undefined))),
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
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  return {
    paths: resolvePaths(process.env),
    runner: realRunner,
    io: terminalIo(),
    env: process.env,
    clock: systemClock,
    uid: process.getuid?.() ?? 501,
    hostname: hostname().replace(/\.local$/, ""),
    nodePath: stableNodePath(process.execPath),
    entry: realpathSync(fileURLToPath(import.meta.url)),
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
}

const invoked = process.argv[1] !== undefined && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
if (invoked) {
  const argv = process.argv.slice(2);
  const run = wantsTui(argv, process.stdin.isTTY === true && process.stdout.isTTY === true)
    ? import("../tui/run.tsx").then((m) => m.runTui(realContext()))
    : runCli(argv, realContext());
  run.then(
    (code) => process.exit(code),
    (e: unknown) => {
      console.error(`oasis: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
