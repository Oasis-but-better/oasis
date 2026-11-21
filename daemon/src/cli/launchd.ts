// launchd LaunchAgent: autostart and restart after a crash. Written and loaded only by `oasis autostart`.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CliContext } from "./context.ts";
import { LAUNCHD_LABEL } from "./paths.ts";
import { daemonEntry } from "./slots.ts";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface PlistSpec {
  nodePath: string;
  entry: string;
  logFile: string;
  /** Environment for the daemon. PATH is captured at setup; launchd's own PATH is minimal. */
  env: Record<string, string>;
}

export function plistContent(spec: PlistSpec): string {
  const args = [spec.nodePath, spec.entry, "start", "--foreground"];
  const env = Object.entries(spec.env)
    .map(([k, v]) => `    <key>${esc(k)}</key>\n    <string>${esc(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join("\n")}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${esc(spec.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(spec.logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
</dict>
</plist>
`;
}

export function plistSpec(ctx: CliContext): PlistSpec {
  const env: Record<string, string> = { PATH: ctx.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin" };
  for (const k of ["OASIS_HOME", "OASIS_USER_HOME", "OASIS_PORT"]) {
    const v = ctx.env[k];
    if (v) env[k] = v;
  }
  return { nodePath: ctx.nodePath, entry: daemonEntry(ctx), logFile: `${ctx.paths.logs}/daemon.log`, env };
}

export function autostartEnabled(ctx: CliContext): boolean {
  return existsSync(ctx.paths.plist);
}

const domain = (ctx: CliContext) => `gui/${ctx.uid}`;

/** Write the plist and load it. launchd starts the daemon at load. */
export async function autostartOn(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  mkdirSync(dirname(ctx.paths.plist), { recursive: true });
  mkdirSync(ctx.paths.logs, { recursive: true });
  writeFileSync(ctx.paths.plist, plistContent(plistSpec(ctx)));
  // Reload cleanly if an older copy is loaded.
  await ctx.runner.run("launchctl", ["bootout", `${domain(ctx)}/${LAUNCHD_LABEL}`]);
  const r = await ctx.runner.run("launchctl", ["bootstrap", domain(ctx), ctx.paths.plist]);
  return r.code === 0
    ? { ok: true, message: "autostart on" }
    : { ok: false, message: `launchctl bootstrap failed: ${r.stderr.trim() || `exit ${r.code}`}` };
}

export async function autostartOff(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  await ctx.runner.run("launchctl", ["bootout", `${domain(ctx)}/${LAUNCHD_LABEL}`]);
  rmSync(ctx.paths.plist, { force: true });
  return { ok: true, message: "autostart off" };
}
