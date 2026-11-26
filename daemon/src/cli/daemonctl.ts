// start, stop, restart, status. The daemon process itself is `runDaemon`, which runs `startDaemon` (src/daemon/).

import { closeSync, constants, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { AGENTS_ON } from "../contract/index.ts";
import { hostname } from "node:os";
import { join } from "node:path";
import { keychainKeySource, startDaemon as startDaemonProcess } from "../daemon/index.ts";
import { openVault } from "../daemon/vault.ts";
import { advertise, createTailnet } from "../server/index.ts";
import { missingSkills, skillsReady, SKILLS_SETUP_HINT } from "../skills/skills.ts";
import { Store } from "../store/index.ts";
import { defaultBrowserPaths, playwrightLauncher } from "../tools/index.ts";
import type { CliContext } from "./context.ts";
import { realRunner } from "./runner.ts";
import { vaultBinPath } from "./vaultSetup.ts";
import { autostartEnabled } from "./launchd.ts";
import { DEFAULT_PORT, LAUNCHD_LABEL } from "./paths.ts";
import { daemonEntry, liveSlot, readState } from "./slots.ts";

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

/**
 * The Mac's stable host name, pinned in `machine.json` on first run. `os.hostname()` follows the network
 * (DHCP can rename it), and the machine id is what the phone keys all of this Mac's data to.
 */
export async function machineHost(ctx: CliContext): Promise<string> {
  const file = join(ctx.paths.root, "machine.json");
  try {
    const saved = (JSON.parse(readFileSync(file, "utf8")) as { host?: unknown }).host;
    if (typeof saved === "string" && saved !== "") return saved;
  } catch {
    // first run, or an unreadable file: derive it again
  }
  const local = await ctx.runner.run("scutil", ["--get", "LocalHostName"], { timeoutMs: 5_000 }).catch(() => null);
  const host = (local?.code === 0 ? local.stdout.trim() : "") || (hostname().split(".")[0] ?? "") || "mac";
  writeFileSync(file, JSON.stringify({ host }, null, 2) + "\n");
  return host;
}

/** macOS `O_EXLOCK`: open takes a flock on the file. Node does not name it. */
const O_EXLOCK = 0x20;

/**
 * Write this process's pid into daemon.pid and hold an exclusive flock on it for the daemon's whole life. `oasis-vault`
 * refuses a caller when nobody holds that lock, so a process that rewrites the file does not pass as the daemon.
 * Returns the fd (kept open; the lock goes when the process exits).
 */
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

/** Foreground daemon: the composition root in `../daemon/`. Resolves after a clean shutdown on SIGTERM or SIGINT. */
export async function runDaemon(ctx: CliContext): Promise<void> {
  mkdirSync(ctx.paths.root, { recursive: true });
  if (daemonRunning(ctx) && readPid(ctx) !== process.pid) throw new Error(`daemon already running (pid ${readPid(ctx)})`);
  // First thing, before any child process: lock daemon.pid and take the vault key. `oasis-vault` releases it once per
  // daemon process, only to the pid in that locked file.
  const pidFd = lockPidFile(ctx.paths.pidFile);
  const releasePid = () => {
    try { closeSync(pidFd); } catch { /* already closed */ }
    if (readPid(ctx) === process.pid) rmSync(ctx.paths.pidFile, { force: true });
  };
  const vault = await openVault({ dataDir: ctx.paths.data, runner: realRunner, helperPath: vaultBinPath(ctx) }).catch((e: unknown) => {
    releasePid();
    throw e;
  });
  const host = await machineHost(ctx);
  // The dedicated Chrome that `oasis setup` installs. Without it the browser tools stay off.
  const browserPaths = defaultBrowserPaths(ctx.paths.userHome);
  const browser = existsSync(browserPaths.chromeDir);
  ctx.io.say(
    browser
      ? `${ctx.clock.now().toISOString()} browser tools on (Chrome at ${browserPaths.chromeDir})`
      : `${ctx.clock.now().toISOString()} browser tools off: no Chrome at ${browserPaths.chromeDir}; run \`oasis setup\``,
  );
  const machineId = host.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
  // Skills come from the agent-kit repo, in ~/.agents/skills (daemon/playbooks.md, "Setup on any machine").
  const missing = missingSkills();
  ctx.io.say(`${ctx.clock.now().toISOString()} skills: ${missing.length ? `missing ${missing.join(", ")}. ${SKILLS_SETUP_HINT}` : "ready"}`);
  const daemon = await startDaemonProcess({
    dataDir: ctx.paths.data,
    workspacesRoot: ctx.paths.workspaces,
    machine: { id: machineId, name: host, host: host.toLowerCase(), model: "Mac", version: ctx.version, ...(AGENTS_ON ? {} : { agents: false }) },
    port: portOf(ctx),
    keys: keychainKeySource(ctx.runner),
    balanceFetch: globalThis.fetch,
    cliRunner: realRunner,
    openedVault: vault,
    skillsReady: () => skillsReady(),
    ...(browser ? { browser: playwrightLauncher(browserPaths) } : {}),
  }).catch((e: unknown) => {
    releasePid();
    throw e;
  });
  const { port } = daemon;
  ctx.io.say(`${ctx.clock.now().toISOString()} oasis daemon ${ctx.version} listening on 127.0.0.1:${port} (pid ${process.pid})`);
  const tail = daemon.server.tailnetAddress;
  ctx.io.say(`${ctx.clock.now().toISOString()} ${tail ? `tailnet: listening on ${tail.host}:${tail.port}` : "tailnet: waiting for Tailscale"}`);
  // The app lists Macs that run Oasis from this announcement, then connects over the tailnet.
  const unadvertise = advertise({ tailnet: createTailnet({ runner: realRunner, port }), port, id: machineId });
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

/** Start detached. With autostart on, launchd starts it; otherwise a detached node process. */
export async function startDaemon(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  if (daemonRunning(ctx)) return { ok: true, message: `already running (pid ${readPid(ctx)})` };
  mkdirSync(ctx.paths.logs, { recursive: true });
  if (autostartEnabled(ctx)) {
    const r = await ctx.runner.run("launchctl", ["bootstrap", `gui/${ctx.uid}`, ctx.paths.plist]);
    // A loaded agent that is not running restarts itself; "already loaded" is not a failure.
    if (r.code !== 0 && !/already|exists|in progress|5:|37:/i.test(r.stderr)) {
      return { ok: false, message: `launchctl bootstrap failed: ${r.stderr.trim() || `exit ${r.code}`}` };
    }
  } else {
    ctx.spawnDetached(ctx.nodePath, [daemonEntry(ctx), "start", "--foreground"], join(ctx.paths.logs, "daemon.log"), ctx.env);
  }
  const up = await waitFor(ctx, () => daemonRunning(ctx), 8000);
  return up
    ? { ok: true, message: `started (pid ${readPid(ctx)})` }
    : { ok: false, message: `did not start; see ${join(ctx.paths.logs, "daemon.log")}` };
}

export async function stopDaemon(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  // Unload first, or KeepAlive restarts the daemon the moment it exits.
  if (autostartEnabled(ctx)) await ctx.runner.run("launchctl", ["bootout", `gui/${ctx.uid}/${LAUNCHD_LABEL}`]);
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
  // A bad build exits within moments; make sure it stays up.
  await ctx.sleep(1500);
  return daemonRunning(ctx) ? r : { ok: false, message: `exited right after start; see ${join(ctx.paths.logs, "daemon.log")}` };
}

export function statusLines(ctx: CliContext): string[] {
  const pid = readPid(ctx);
  const up = pid !== null && alive(pid);
  const state = readState(ctx.paths);
  const lines = [
    `daemon     ${up ? `running (pid ${pid}, port ${portOf(ctx)})` : "stopped"}`,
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
