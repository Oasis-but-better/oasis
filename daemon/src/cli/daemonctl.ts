// start, stop, restart, status. The daemon process itself is `runDaemon`, which runs `startDaemon` (src/daemon/).

import { closeSync, constants, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { startDaemon as startDaemonProcess } from "../daemon/index.ts";
import { advertise, createTailnet } from "../server/index.ts";
import { skillsReady } from "../skills/skills.ts";
import { Store } from "../store/index.ts";
import type { CliContext } from "./context.ts";
import { realRunner } from "./runner.ts";
import { createHostsControl } from "./hosts.ts";
import { autostartEnabled, jobLoaded, stalePlists, waitUnloaded } from "./launchd.ts";
import { DEFAULT_PORT, LAUNCHD_LABEL } from "./paths.ts";
import { cliEntry, liveSlot, readState } from "./slots.ts";

export const portOf = (ctx: CliContext) => Number(ctx.env.OASIS_PORT) || DEFAULT_PORT;

export function readPid(ctx: CliContext): number | null {
  try {
    const n = Number(readFileSync(ctx.paths.pidFile, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function daemonRunning(ctx: CliContext): boolean {
  const pid = readPid(ctx);
  return pid !== null && alive(pid);
}

export async function machineHost(ctx: CliContext): Promise<string> {
  const file = join(ctx.paths.root, "machine.json");
  try {
    const saved = (JSON.parse(readFileSync(file, "utf8")) as { host?: unknown }).host;
    if (typeof saved === "string" && saved !== "") return saved;
  } catch {
    // first run
  }
  const local = await ctx.runner.run("scutil", ["--get", "LocalHostName"], { timeoutMs: 5_000 }).catch(() => null);
  const host = (local?.code === 0 ? local.stdout.trim() : "") || (hostname().split(".")[0] ?? "") || "mac";
  writeFileSync(file, JSON.stringify({ host }, null, 2) + "\n");
  return host;
}

const O_EXLOCK = 0x20;

export function lockPidFile(path: string): number {
  const lock = process.platform === "darwin" ? O_EXLOCK | constants.O_NONBLOCK : 0;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | lock, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EAGAIN" || (e as NodeJS.ErrnoException).code === "EWOULDBLOCK") throw new Error("daemon already running (daemon.pid is locked)");
    throw e;
  }
  ftruncateSync(fd, 0);
  writeSync(fd, `${process.pid}\n`, 0);
  return fd;
}

async function detectMacModel(runner: typeof realRunner): Promise<string> {
  const hw = await runner.run("sysctl", ["-n", "hw.model"], { timeoutMs: 2000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const raw = hw.code === 0 ? hw.stdout.trim() : "";
  if (/macbookpro/i.test(raw)) return "MacBook Pro";
  if (/macbookair/i.test(raw)) return "MacBook Air";
  if (/macbook/i.test(raw)) return "MacBook";
  if (/macmini/i.test(raw)) return "Mac mini";
  if (/macstudio/i.test(raw)) return "Mac Studio";
  if (/imac/i.test(raw)) return "iMac";
  if (/macpro/i.test(raw)) return "Mac Pro";
  const sp = await runner.run("system_profiler", ["SPHardwareDataType"], { timeoutMs: 4000 }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
  const m = /^\s*Model Name:\s*(.+)$/m.exec(sp.stdout)?.[1]?.trim();
  if (m && m !== "Unknown") return m;
  return raw || "Mac";
}

export async function runDaemon(ctx: CliContext): Promise<void> {
  mkdirSync(ctx.paths.root, { recursive: true });
  if (daemonRunning(ctx) && readPid(ctx) !== process.pid) throw new Error(`daemon already running (pid ${readPid(ctx)})`);
  const pidFd = lockPidFile(ctx.paths.pidFile);
  const releasePid = () => {
    try { closeSync(pidFd); } catch { /* already closed */ }
    if (readPid(ctx) === process.pid) rmSync(ctx.paths.pidFile, { force: true });
  };
  const host = await machineHost(ctx);
  // The dev daemon shows beside the live Mac in the app: tell them apart.
  const model = `${await detectMacModel(realRunner)}${ctx.env.OASIS_DEV === "1" ? " (dev)" : ""}`;
  const machineId = host.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  const daemon = await startDaemonProcess({
    dataDir: ctx.paths.data,
    workspacesRoot: ctx.paths.workspaces,
    userHome: ctx.paths.userHome,
    machine: { id: machineId, name: host, host: host.toLowerCase(), model, version: ctx.version },
    port: portOf(ctx),
    cliRunner: realRunner,
    hosts: createHostsControl(ctx),
    skillsReady: () => skillsReady(),
    dev: ctx.env.OASIS_DEV === "1",
    log: (line) => ctx.io.say(line),
  }).catch((e: unknown) => {
    releasePid();
    throw e;
  });
  const { port } = daemon;
  ctx.io.say(`${ctx.clock.now().toISOString()} oasis daemon ${ctx.version} listening on 127.0.0.1:${port} (pid ${process.pid})`);
  ctx.io.say(`${ctx.clock.now().toISOString()} workspace home: ${ctx.paths.workspaces}`);
  const tail = daemon.server.tailnetAddress;
  ctx.io.say(`${ctx.clock.now().toISOString()} ${ctx.env.OASIS_DEV === "1" ? "dev mode: loopback only" : tail ? `tailnet: listening on ${tail.host}:${tail.port}` : "tailnet: waiting for Tailscale"}`);
  // OASIS_DEV=1: loopback only, no Bonjour, so a real phone never finds the dev daemon.
  const unadvertise = ctx.env.OASIS_DEV === "1" ? () => undefined : advertise({ tailnet: createTailnet({ runner: realRunner, port }), port, id: machineId });
  await new Promise<void>((resolve) => {
    const stop = () => resolve();
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  });
  unadvertise();
  await daemon.close();
  releasePid();
  ctx.io.say(`${ctx.clock.now().toISOString()} oasis daemon stopped`);
}

async function waitFor(ctx: CliContext, cond: () => boolean, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 200) {
    if (cond()) return true;
    await ctx.sleep(200);
  }
  return cond();
}

/** Why a daemon that did not come up is down: launchd's last exit code, and a node path that is gone. */
async function downReason(ctx: CliContext): Promise<string> {
  const parts: string[] = [];
  if (autostartEnabled(ctx) && (await jobLoaded(ctx, LAUNCHD_LABEL))) {
    const p = await ctx.runner.run("launchctl", ["print", `gui/${ctx.uid}/${LAUNCHD_LABEL}`]);
    const m = /last exit code = (.+)/.exec(p.stdout);
    if (m) parts.push(`launchd last exit code ${m[1]!.trim()}`);
  }
  const stale = stalePlists(ctx).find((s) => s.label === LAUNCHD_LABEL);
  if (stale?.missing) parts.push(`the node path ${stale.node} is gone`);
  return parts.length ? `${parts.join("; ")}; ` : "";
}

export async function startDaemon(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  if (daemonRunning(ctx)) return { ok: true, message: `already running (pid ${readPid(ctx)})` };
  mkdirSync(ctx.paths.logs, { recursive: true });
  if (autostartEnabled(ctx)) {
    const r = await ctx.runner.run("launchctl", ["bootstrap", `gui/${ctx.uid}`, ctx.paths.plist]);
    if (r.code !== 0 && !/already|exists|in progress|5:|37:/i.test(r.stderr)) {
      return { ok: false, message: `launchctl bootstrap failed: ${r.stderr.trim() || `exit ${r.code}`}` };
    }
  } else {
    ctx.spawnDetached(ctx.nodePath, [cliEntry(ctx), "start", "--foreground"], join(ctx.paths.logs, "daemon.log"), ctx.env);
  }
  const up = await waitFor(ctx, () => daemonRunning(ctx), 8000);
  return up
    ? { ok: true, message: `started (pid ${readPid(ctx)})` }
    : { ok: false, message: `did not start; ${await downReason(ctx)}see ${join(ctx.paths.logs, "daemon.log")}` };
}

export async function stopDaemon(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  if (autostartEnabled(ctx)) {
    await ctx.runner.run("launchctl", ["bootout", `gui/${ctx.uid}/${LAUNCHD_LABEL}`]);
    await waitUnloaded(ctx, LAUNCHD_LABEL, "user");
  }
  const pid = readPid(ctx);
  if (pid === null || !alive(pid)) {
    rmSync(ctx.paths.pidFile, { force: true });
    return { ok: true, message: "not running" };
  }
  process.kill(pid, "SIGTERM");
  if (!(await waitFor(ctx, () => !alive(pid), 5000))) {
    process.kill(pid, "SIGKILL");
    await waitFor(ctx, () => !alive(pid), 2000);
  }
  rmSync(ctx.paths.pidFile, { force: true });
  return { ok: true, message: `stopped (pid ${pid})` };
}

export async function restartDaemon(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  await stopDaemon(ctx);
  const r = await startDaemon(ctx);
  if (!r.ok) return r;
  await ctx.sleep(1500);
  return daemonRunning(ctx) ? r : { ok: false, message: `exited right after start; ${await downReason(ctx)}see ${join(ctx.paths.logs, "daemon.log")}` };
}

export function statusLines(ctx: CliContext): string[] {
  const pid = readPid(ctx);
  const up = pid !== null && alive(pid);
  const state = readState(ctx.paths);
  const lines = [
    `daemon     ${up ? `running (pid ${pid}, port ${portOf(ctx)})` : "stopped"}`,
    `workspaces ${ctx.paths.workspaces}`,
    `version    ${ctx.version}${state.commit ? `, build ${state.commit.slice(0, 7)} (slot ${liveSlot(ctx.paths) ?? "-"})` : ""}`,
    `autostart  ${autostartEnabled(ctx) ? "on" : "off"}`,
  ];
  if (existsSync(join(ctx.paths.data, "oasis.db"))) {
    const store = new Store({ dataDir: ctx.paths.data });
    try {
      const active = store.listTokens().filter((t) => t.revoked_at === null).length;
      lines.push(`devices    ${active} paired`);
    } finally {
      store.close();
    }
  } else {
    lines.push("devices    0 paired");
  }
  return lines;
}
