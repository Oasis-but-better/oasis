// launchd jobs: plist generation (pure), then write + load. Used for the update schedule,
// the Claude hosts (LaunchAgents) and the power tick (LaunchDaemon).

import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { CliContext } from "./context.ts";
import { LAUNCHD_LABEL, UPDATE_LABEL } from "./paths.ts";
import { localBinDir } from "./runner.ts";
import { cliEntry } from "./slots.ts";
import { isCellarPinned } from "./stableNode.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface PlistSpec {
  label: string;
  args: string[];
  logFile: string;
  /** Environment. PATH is captured at setup; launchd's own PATH is minimal. */
  env?: Record<string, string>;
  workingDirectory?: string;
  runAtLoad?: boolean;
  keepAlive?: boolean;
  throttleInterval?: number;
  /** Run every N seconds. */
  startInterval?: number;
  /** Run daily at this time. */
  startCalendar?: { hour: number; minute: number };
}

export function plistContent(spec: PlistSpec): string {
  const entry = (k: string, v: string) => `  <key>${k}</key>\n  ${v}`;
  const rows = [
    entry("Label", `<string>${esc(spec.label)}</string>`),
    entry("ProgramArguments", `<array>\n${spec.args.map((a) => `    <string>${esc(a)}</string>`).join("\n")}\n  </array>`),
    ...(spec.workingDirectory ? [entry("WorkingDirectory", `<string>${esc(spec.workingDirectory)}</string>`)] : []),
    ...(spec.runAtLoad ? [entry("RunAtLoad", "<true/>")] : []),
    ...(spec.keepAlive ? [entry("KeepAlive", "<true/>")] : []),
    ...(spec.throttleInterval ? [entry("ThrottleInterval", `<integer>${spec.throttleInterval}</integer>`)] : []),
    ...(spec.startInterval ? [entry("StartInterval", `<integer>${spec.startInterval}</integer>`)] : []),
    ...(spec.startCalendar
      ? [entry("StartCalendarInterval", `<dict>\n    <key>Hour</key>\n    <integer>${spec.startCalendar.hour}</integer>\n    <key>Minute</key>\n    <integer>${spec.startCalendar.minute}</integer>\n  </dict>`)]
      : []),
    entry("StandardOutPath", `<string>${esc(spec.logFile)}</string>`),
    entry("StandardErrorPath", `<string>${esc(spec.logFile)}</string>`),
    ...(spec.env && Object.keys(spec.env).length > 0
      ? [entry("EnvironmentVariables", `<dict>\n${Object.entries(spec.env).map(([k, v]) => `    <key>${esc(k)}</key>\n    <string>${esc(v)}</string>`).join("\n")}\n  </dict>`)]
      : []),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
${rows.join("\n")}
</dict>
</plist>
`;
}

/** The environment every job gets: PATH (always with `~/.local/bin`) plus the Oasis path overrides. */
export function jobEnv(ctx: CliContext): Record<string, string> {
  const env: Record<string, string> = { PATH: ctx.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin" };
  // The native installers put claude and agy in ~/.local/bin, which launchd's PATH lacks. Always there, so a job written before the install works after it.
  const local = localBinDir(ctx.paths.userHome);
  if (!env.PATH!.split(":").includes(local)) env.PATH = `${env.PATH}:${local}`;
  for (const k of ["OASIS_HOME", "OASIS_USER_HOME"]) {
    const v = ctx.env[k];
    if (v) env[k] = v;
  }
  if (!env.OASIS_USER_HOME && !env.OASIS_HOME) env.OASIS_USER_HOME = ctx.paths.userHome;
  return env;
}

/** `mkdir -p`; under sudo, the folders it creates belong to the invoking user (SUDO_UID:SUDO_GID), as the files do. */
export function mkdirOwned(dir: string, env: NodeJS.ProcessEnv): void {
  const first = mkdirSync(dir, { recursive: true });
  if (!first || !env.SUDO_UID || !env.SUDO_GID) return;
  const rel = relative(first, dir);
  let at = first;
  chownSync(at, Number(env.SUDO_UID), Number(env.SUDO_GID));
  for (const part of rel ? rel.split(sep) : []) chownSync((at = join(at, part)), Number(env.SUDO_UID), Number(env.SUDO_GID));
}

export type Domain = "user" | "system";
const target = (ctx: CliContext, d: Domain) => (d === "system" ? "system" : `gui/${ctx.uid}`);

export const jobLoaded = async (ctx: CliContext, label: string, d: Domain = "user"): Promise<boolean> =>
  (await ctx.runner.run("launchctl", ["print", `${target(ctx, d)}/${label}`])).code === 0;

/** `bootout` returns before the job is gone; a `bootstrap` in that window fails with error 5. Wait up to ~10 s. */
export async function waitUnloaded(ctx: CliContext, label: string, d: Domain): Promise<void> {
  for (let i = 0; i < 20 && (await jobLoaded(ctx, label, d)); i++) await ctx.sleep(500);
}

/** The last exit code launchd reports for a loaded job; undefined when it never exited or is not loaded. */
export async function jobLastExit(ctx: CliContext, label: string, d: Domain = "user"): Promise<number | undefined> {
  const r = await ctx.runner.run("launchctl", ["print", `${target(ctx, d)}/${label}`], { timeoutMs: 10_000 });
  if (r.code !== 0) return undefined;
  const m = /last exit code = (-?\d+)/.exec(r.stdout);
  return m ? Number(m[1]) : undefined;
}

/** Write the plist, then load it (unloading an older copy first). A loaded job with the same plist is left running. */
export async function installJob(ctx: CliContext, plistFile: string, spec: PlistSpec, d: Domain = "user"): Promise<{ ok: boolean; message: string }> {
  const content = plistContent(spec);
  const loaded = await jobLoaded(ctx, spec.label, d);
  if (loaded && existsSync(plistFile) && readFileSync(plistFile, "utf8") === content) return { ok: true, message: `${spec.label} already running` };
  mkdirSync(dirname(plistFile), { recursive: true });
  mkdirOwned(dirname(spec.logFile), ctx.env);
  writeFileSync(plistFile, content);
  if (loaded) {
    await ctx.runner.run("launchctl", ["bootout", `${target(ctx, d)}/${spec.label}`]);
    await waitUnloaded(ctx, spec.label, d);
  }
  const r = await ctx.runner.run("launchctl", ["bootstrap", target(ctx, d), plistFile]);
  if (r.code === 0) return { ok: true, message: `${spec.label} loaded` };
  rmSync(plistFile, { force: true });
  return { ok: false, message: `launchctl bootstrap ${spec.label} failed: ${r.stderr.trim() || `exit ${r.code}`}` };
}

/** Unload and remove. A job that is not there is fine. */
export async function removeJob(ctx: CliContext, plistFile: string, label: string, d: Domain = "user"): Promise<boolean> {
  const had = existsSync(plistFile);
  await ctx.runner.run("launchctl", ["bootout", `${target(ctx, d)}/${label}`]);
  rmSync(plistFile, { force: true });
  return had;
}

// ---- the daemon's autostart (`oasis autostart`) ----

export const autostartEnabled = (ctx: CliContext): boolean => existsSync(ctx.paths.plist);

export function daemonPlistSpec(ctx: CliContext): PlistSpec {
  const env = jobEnv(ctx);
  for (const k of ["OASIS_PORT"]) if (ctx.env[k]) env[k] = ctx.env[k]!;
  return {
    label: LAUNCHD_LABEL,
    args: [ctx.nodePath, cliEntry(ctx), "start", "--foreground"],
    logFile: `${ctx.paths.logs}/daemon.log`,
    env,
    runAtLoad: true,
    keepAlive: true,
    throttleInterval: 10,
  };
}

/** Write the plist and load it. launchd starts the daemon at load. */
export async function autostartOn(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  const r = await installJob(ctx, ctx.paths.plist, daemonPlistSpec(ctx));
  return r.ok ? { ok: true, message: "autostart on" } : r;
}

export async function autostartOff(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  await removeJob(ctx, ctx.paths.plist, LAUNCHD_LABEL);
  return { ok: true, message: "autostart off" };
}

// ---- stale node paths and entries ----

const FIRST_ARG = /(<key>ProgramArguments<\/key>\s*<array>\s*<string>)([^<]*)(<\/string>)/;
const SECOND_ARG = /(<key>ProgramArguments<\/key>\s*<array>\s*<string>[^<]*<\/string>\s*<string>)([^<]*)(<\/string>)/;
const PATH_VALUE = /(<key>PATH<\/key>\s*<string>)([^<]*)(<\/string>)/;
const unesc = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

export interface StalePlist {
  file: string;
  label: string;
  /** The node path the plist runs now. */
  node: string;
  /** The node path is stale: the binary is gone or pinned to a Cellar version other than `ctx.nodePath`. */
  nodeStale: boolean;
  /** The binary is gone, rather than only pinned to a Cellar version. */
  missing: boolean;
  /** Set when the job runs a `main.js` other than `cliEntry(ctx)`: the one it runs now. */
  entry?: string;
  /** The job's PATH lacks `~/.local/bin` (where claude and agy install): the PATH it has now. */
  path?: string;
}

/** The root a plist belongs to: its OASIS_HOME, else the default `~/.oasis`. */
function plistRoot(ctx: CliContext, xml: string): string {
  const m = /<key>OASIS_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
  return m ? unesc(m[1]!) : join(ctx.paths.userHome, ".oasis");
}

/** Oasis LaunchAgents (`com.oasis.*`, `dev.oasis.*`) with a stale program: a node binary that is gone or pinned to a Cellar version other than `ctx.nodePath`,
 *  or (the daemon and update jobs of this root only) a `main.js` other than the installed build's `cliEntry(ctx)`, such as an old source-clone build. */
export function stalePlists(ctx: CliContext): StalePlist[] {
  let names: string[];
  try {
    names = readdirSync(ctx.paths.launchAgents);
  } catch {
    return [];
  }
  const want = cliEntry(ctx);
  const slotted = want.startsWith(ctx.paths.app.current);
  const out: StalePlist[] = [];
  for (const name of names.filter((n) => /^(com|dev)\.oasis\..*\.plist$/.test(n))) {
    const file = join(ctx.paths.launchAgents, name);
    const label = name.slice(0, -".plist".length);
    const xml = readFileSync(file, "utf8");
    const m = FIRST_ARG.exec(xml);
    const node = m ? unesc(m[2]!) : "";
    const missing = !existsSync(node);
    const nodeStale = node.startsWith("/") && basename(node) === "node" && node !== ctx.nodePath && (missing || isCellarPinned(node));
    let entry: string | undefined;
    if (slotted && (label === LAUNCHD_LABEL || label === UPDATE_LABEL) && plistRoot(ctx, xml) === ctx.paths.root) {
      const e = SECOND_ARG.exec(xml);
      const cur = e ? unesc(e[2]!) : "";
      if (cur.startsWith("/") && cur.endsWith("/dist/cli/main.js") && cur !== want) entry = cur;
    }
    let path: string | undefined;
    const pm = PATH_VALUE.exec(xml);
    if (pm && plistRoot(ctx, xml) === ctx.paths.root && !unesc(pm[2]!).split(":").includes(localBinDir(ctx.paths.userHome))) path = unesc(pm[2]!);
    if (nodeStale || entry || path !== undefined) out.push({ file, label, node, nodeStale, missing: nodeStale && missing, ...(entry ? { entry } : {}), ...(path !== undefined ? { path } : {}) });
  }
  return out;
}

/** Point every stale plist at `ctx.nodePath` and `cliEntry(ctx)` and reload the jobs that were loaded (bootout, bootstrap: RunAtLoad starts it on the new build).
 *  `skipReload` names jobs whose plist is rewritten but not reloaded (the caller restarts them).
 *  The job this process runs in (XPC_SERVICE_NAME) is not booted out from inside: its plist is rewritten and a detached
 *  script reloads it once this process and its parent (the CLI that ran `update --finish`) have exited. */
export async function healPlists(ctx: CliContext, opts: { skipReload?: string[] } = {}): Promise<string[]> {
  const out: string[] = [];
  for (const p of stalePlists(ctx)) {
    let xml = readFileSync(p.file, "utf8");
    if (p.nodeStale) xml = xml.replace(FIRST_ARG, (_m, a: string, _o: string, c: string) => `${a}${esc(ctx.nodePath)}${c}`);
    if (p.entry) xml = xml.replace(SECOND_ARG, (_m, a: string, _o: string, c: string) => `${a}${esc(cliEntry(ctx))}${c}`);
    if (p.path !== undefined) xml = xml.replace(PATH_VALUE, (_m, a: string, _o: string, c: string) => `${a}${esc(`${p.path}:${localBinDir(ctx.paths.userHome)}`)}${c}`);
    writeFileSync(p.file, xml);
    if (!opts.skipReload?.includes(p.label) && (await jobLoaded(ctx, p.label))) {
      const dom = target(ctx, "user");
      if (ctx.env.XPC_SERVICE_NAME === p.label) {
        const q = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
        const script = `while kill -0 ${process.pid} 2>/dev/null || kill -0 ${process.ppid} 2>/dev/null; do sleep 1; done; sleep 2; launchctl bootout ${q(`${dom}/${p.label}`)}; launchctl bootstrap ${q(dom)} ${q(p.file)}`;
        mkdirSync(ctx.paths.logs, { recursive: true });
        ctx.spawnDetached("/bin/sh", ["-c", script], join(ctx.paths.logs, "reload.log"), ctx.env);
      } else {
        await ctx.runner.run("launchctl", ["bootout", `${dom}/${p.label}`]);
        await waitUnloaded(ctx, p.label, "user");
        await ctx.runner.run("launchctl", ["bootstrap", dom, p.file]);
      }
    }
    if (p.nodeStale) out.push(`${p.label}: node ${p.node} -> ${ctx.nodePath}`);
    if (p.entry) out.push(`${p.label}: entry ${p.entry} -> ${cliEntry(ctx)}`);
    if (p.path !== undefined) out.push(`${p.label}: PATH gains ${localBinDir(ctx.paths.userHome)}`);
  }
  return out;
}
