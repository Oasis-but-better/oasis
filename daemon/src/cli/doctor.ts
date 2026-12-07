// `oasis doctor`: tools, sign-ins, skills links, power, launchd jobs, disk. Changes nothing. Exit 1 on a problem.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { runChecks } from "./checks.ts";
import { readConfig } from "./config.ts";
import { listWorkspaces } from "./wsStore.ts";
import type { CliContext } from "./context.ts";
import { notTrusted } from "./hosts.ts";
import { jobLastExit, jobLoaded, stalePlists } from "./launchd.ts";
import { daemonRunning } from "./daemonctl.ts";
import { autostartEnabled } from "./launchd.ts";
import { claudeLabel, LAUNCHD_LABEL, POWER_LABEL, UPDATE_LABEL } from "./paths.ts";
import { decide, defaultProfile, profilePolicy, readPolicy, readState, sleepDisabled } from "./power.ts";
import { runSkills } from "./skillsCmd.ts";
import { runTool } from "./runner.ts";

export interface Finding {
  status: "ok" | "warn" | "fail";
  label: string;
  detail: string;
  hint?: string;
}

const MARK = { ok: "[ ok ]", warn: "[warn]", fail: "[FAIL]" } as const;
export const formatFinding = (f: Finding): string[] => [`${MARK[f.status]} ${f.label.padEnd(14)} ${f.detail}`, ...(f.hint && f.status !== "ok" ? [`       ${f.hint}`] : [])];

/** Free space below this many GB is a warning; below the fail line, a problem. */
export const DISK_WARN_GB = 10;
export const DISK_FAIL_GB = 2;

export function parseFreeGb(df: string): number | undefined {
  const cols = df.trim().split("\n")[1]?.trim().split(/\s+/);
  const kb = Number(cols?.[3]);
  return Number.isFinite(kb) && cols ? kb / 1024 / 1024 : undefined;
}

export async function gatherFindings(ctx: CliContext): Promise<Finding[]> {
  const { runner, paths } = ctx;
  const config = readConfig(paths);
  const out: Finding[] = [];

  for (const r of await runChecks(runner, undefined, paths.userHome)) {
    out.push({ status: r.status === "ok" ? "ok" : "fail", label: r.label, detail: r.detail, ...(r.hint ? { hint: r.hint } : {}) });
  }

  const skills = await runSkills(ctx, { mode: "--check", quiet: true });
  out.push(
    skills.code === 0
      ? { status: "ok", label: "Skills", detail: "links in place" }
      : { status: "fail", label: "Skills", detail: skills.output.split("\n").filter((l) => /DRIFT|not found|FAIL/.test(l)).slice(0, 3).join(" | ") || "check failed", hint: "Run: oasis skills" },
  );

  const state = await readState(runner);
  const policy = readPolicy(paths) ?? profilePolicy(defaultProfile(state.kind));
  const want = decide(state, policy).disablesleep;
  const jobOn = await jobLoaded(ctx, POWER_LABEL, "system");
  const disabled = (await sleepDisabled(runner)) ? 1 : 0;
  out.push(
    want === 1 && !jobOn
      ? { status: "warn", label: "Power", detail: `${state.kind}: policy wants the Mac awake, power job not installed`, hint: "Run: sudo oasis power install" }
      : { status: "ok", label: "Power", detail: `${state.kind}, SleepDisabled ${disabled}${jobOn ? ", power job installed" : ""}` },
  );

  const workspaces = listWorkspaces(ctx);
  const claudeOn = workspaces.some((w) => w.hosts?.claude);
  const agyOn = config.hosts.agy || workspaces.some((w) => w.hosts?.agy);
  if (claudeOn) {
    for (const w of workspaces.filter((x) => x.hosts?.claude)) {
      if (notTrusted(ctx, w.id)) out.push({ status: "fail", label: `host ${w.id}`, detail: "claude exited: Workspace not trusted", hint: `Run: oasis hosts enable claude --workspace ${w.id}` });
      else if (!(await jobLoaded(ctx, claudeLabel(ctx.paths, w.id)))) out.push({ status: "fail", label: `host ${w.id}`, detail: "claude host not loaded", hint: `Run: oasis hosts enable claude --workspace ${w.id}` });
      else {
        const exit = await jobLastExit(ctx, claudeLabel(ctx.paths, w.id));
        out.push(exit !== undefined && exit !== 0
          ? { status: "warn", label: `host ${w.id}`, detail: `claude host loaded, but its last exit code was ${exit}`, hint: `See the log: ${join(paths.logs, `claude-${w.id}.log`)}` }
          : { status: "ok", label: `host ${w.id}`, detail: "claude host loaded" });
      }
    }
  }
  if (agyOn) {
    const r = await runTool(runner, paths.userHome, "agy", ["remote-control", "status"], { timeoutMs: 20_000 });
    out.push(r.code === 0 ? { status: "ok", label: "agy host", detail: r.stdout.trim().split("\n")[0] || "running" } : { status: "fail", label: "agy host", detail: r.notFound ? "agy not installed" : "not running", hint: "Run: oasis hosts enable agy" });
  }
  if (existsSync(join(paths.launchAgents, `${UPDATE_LABEL}.plist`))) {
    out.push((await jobLoaded(ctx, UPDATE_LABEL)) ? { status: "ok", label: "update job", detail: "daily update loaded" } : { status: "fail", label: "update job", detail: "plist present, not loaded", hint: "Run: oasis update --schedule on" });
  }
  for (const p of stalePlists(ctx)) {
    if (p.nodeStale) {
      out.push(
        p.missing
          ? { status: "fail", label: "job node", detail: `${p.label} runs ${p.node}, which is gone`, hint: "Run: oasis update" }
          : { status: "warn", label: "job node", detail: `${p.label} is pinned to a Homebrew Cellar path (${p.node})`, hint: "Run: oasis update" },
      );
    }
    if (p.path !== undefined) out.push({ status: "warn", label: "job PATH", detail: `${p.label} lacks ~/.local/bin on its PATH (claude and agy install there)`, hint: "Run: oasis update" });
    if (p.entry) out.push({ status: "fail", label: "job entry", detail: `${p.label === LAUNCHD_LABEL ? "daemon" : p.label} job runs ${p.entry}, not the installed build`, hint: "Run: oasis update" });
  }
  out.push(
    daemonRunning(ctx)
      ? { status: "ok", label: "Daemon", detail: `running${autostartEnabled(ctx) ? ", autostart on" : ""}` }
      : { status: "warn", label: "Daemon", detail: "not running (the iPhone app cannot connect)", hint: "Run: oasis start" },
  );
  if (!autostartEnabled(ctx)) out.push({ status: "warn", label: "Autostart", detail: "daemon does not start at login", hint: "Run: oasis autostart on" });
  if (claudeOn || agyOn) {
    const login = await runner.run("defaults", ["read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser"]);
    if (login.code !== 0) out.push({ status: "warn", label: "Auto-login", detail: "off: hosts stay down after a reboot until you log in", hint: "System Settings, Users & Groups, Automatic login (excludes FileVault)" });
  }

  const df = parseFreeGb((await runner.run("df", ["-k", paths.userHome])).stdout);
  if (df !== undefined) {
    const gb = `${df.toFixed(1)} GB free`;
    out.push(df < DISK_FAIL_GB ? { status: "fail", label: "Disk", detail: gb } : df < DISK_WARN_GB ? { status: "warn", label: "Disk", detail: gb } : { status: "ok", label: "Disk", detail: gb });
  }
  return out;
}

export async function runDoctor(ctx: CliContext): Promise<number> {
  const findings = await gatherFindings(ctx);
  for (const f of findings) for (const l of formatFinding(f)) ctx.io.say(l);
  const bad = findings.filter((f) => f.status === "fail").length;
  ctx.io.say(bad > 0 ? `${bad} problem${bad === 1 ? "" : "s"}` : "all good");
  return bad > 0 ? 1 : 0;
}
