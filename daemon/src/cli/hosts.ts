// The agents' own remote-control hosts. Claude: one LaunchAgent per workspace. Antigravity: `agy remote-control`,
// one per machine, which installs its own LaunchAgent.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Args } from "./args.ts";
import type { Workspace } from "../contract/index.ts";
import type { Config } from "./config.ts";
import { DEFAULT_PERMISSION_MODE, readConfig, writeConfig } from "./config.ts";
import type { CliContext } from "./context.ts";
import { installJob, jobEnv, jobLoaded, removeJob } from "./launchd.ts";
import { listWorkspaces, workspaceCommand } from "./wsStore.ts";
import type { PlistSpec } from "./launchd.ts";
import { claudeLabel } from "./paths.ts";
import { cliEntry } from "./slots.ts";
import { trustAgyWorkspace, trustClaudeWorkspace } from "./trust.ts";

/** What a host needs to know about a workspace: its id (the job name) and folder. */
export interface WorkspaceEntry {
  name: string;
  path: string;
}

export const entryOf = (w: Workspace): WorkspaceEntry => ({ name: w.id, path: w.folder });

const plistFile = (ctx: CliContext, workspace: string) => join(ctx.paths.launchAgents, `${claudeLabel(workspace)}.plist`);
const logFile = (ctx: CliContext, workspace: string) => join(ctx.paths.logs, `claude-${workspace}.log`);

export function claudeHostSpec(ctx: CliContext, ws: WorkspaceEntry, config: Config): PlistSpec {
  const spawn = existsSync(join(ws.path, ".git")) ? "worktree" : "same-dir";
  return {
    label: claudeLabel(ws.name),
    args: ["/usr/bin/env", "claude", "remote-control", "--name", ws.name, "--spawn", spawn, "--permission-mode", config.claudePermissionMode ?? DEFAULT_PERMISSION_MODE],
    workingDirectory: ws.path,
    runAtLoad: true,
    keepAlive: true,
    throttleInterval: 30,
    logFile: logFile(ctx, ws.name),
    env: jobEnv(ctx),
  };
}

/** Mark the folder trusted, write the plist, load it. */
export async function enableClaudeHost(ctx: CliContext, ws: WorkspaceEntry, config: Config): Promise<{ ok: boolean; message: string }> {
  try {
    trustClaudeWorkspace(ctx.paths.claudeJson, ws.path);
  } catch (e) {
    return { ok: false, message: `${ws.name}: ${(e as Error).message}` };
  }
  return installJob(ctx, plistFile(ctx, ws.name), claudeHostSpec(ctx, ws, config));
}

export async function disableClaudeHost(ctx: CliContext, workspace: string): Promise<boolean> {
  return removeJob(ctx, plistFile(ctx, workspace), claudeLabel(workspace));
}

/** Add a folder to Antigravity's trusted workspaces, when the owner uses that host. */
export function trustForAgy(ctx: CliContext, path: string): string | undefined {
  try {
    trustAgyWorkspace(ctx.paths.agySettings, path);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** Make sure the one agy daemon runs: start it when `status` says it does not. */
export async function ensureAgyRunning(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  const st = await ctx.runner.run("agy", ["remote-control", "status"], { timeoutMs: 20_000 });
  if (st.notFound) return { ok: false, message: "agy is not installed" };
  if (st.code === 0 && !/not running|stopped|inactive/i.test(st.stdout + st.stderr)) return { ok: true, message: "agy host running" };
  const r = await ctx.runner.run("agy", ["remote-control", "start", "--name", ctx.hostname], { timeoutMs: 60_000 });
  return r.code === 0 ? { ok: true, message: "agy host started" } : { ok: false, message: `agy host start failed: ${r.stderr.trim() || `exit ${r.code}`}` };
}

export interface HostChoice {
  claude: boolean;
  agy: boolean;
}

/** Per agent: the flag when given (`--claude`/`--no-claude`), else ask, with `config.hosts` as the default answer. */
export async function resolveHostChoice(ctx: CliContext, args: Args, config: Config): Promise<HostChoice> {
  const pick = async (name: "claude" | "agy", question: string): Promise<boolean> => {
    if (args.flags.has(`--no-${name}`)) return false;
    if (args.flags.has(`--${name}`)) return true;
    return ctx.io.confirm(question, config.hosts[name]);
  };
  return {
    claude: await pick("claude", "Run a Claude Code remote-control host for this workspace?"),
    agy: await pick("agy", "Offer this workspace to Antigravity remote control?"),
  };
}

/** Apply the choice to a workspace the owner just added. */
export async function onWorkspaceAdded(ctx: CliContext, ws: WorkspaceEntry, config: Config, choice: HostChoice): Promise<string[]> {
  const lines: string[] = [];
  if (choice.claude) lines.push((await enableClaudeHost(ctx, ws, config)).message);
  if (choice.agy) {
    lines.push(trustForAgy(ctx, ws.path) ?? `${ws.name}: trusted for Antigravity`);
    lines.push((await ensureAgyRunning(ctx)).message);
  }
  return lines;
}

/** A host that exits with `Workspace not trusted` leaves the line in its log. */
export function notTrusted(ctx: CliContext, workspace: string): boolean {
  try {
    return /Workspace not trusted/.test(readFileSync(logFile(ctx, workspace), "utf8").split("\n").slice(-50).join("\n"));
  } catch {
    return false;
  }
}

const USAGE = "usage: oasis hosts [status|enable|disable] [claude|agy] [--workspace <name>]\n  enable|disable without --workspace changes only the machine default in config";

/** Save the choice with the workspace, in the daemon's store. */
async function saveHosts(ctx: CliContext, w: Workspace, hosts: { claude?: boolean; agy?: boolean }): Promise<void> {
  await workspaceCommand(ctx, "workspace.update", { workspace: w.id, hosts });
}

export async function runHosts(ctx: CliContext, sub: string | undefined, which: string | undefined, workspace: string | undefined): Promise<number> {
  const { io } = ctx;
  const config = readConfig(ctx.paths);
  const action = sub ?? "status";
  if (!["status", "enable", "disable"].includes(action) || (which !== undefined && which !== "claude" && which !== "agy")) return (io.say(USAGE), 1);
  const all = listWorkspaces(ctx);
  const targets = workspace ? all.filter((w) => w.id === workspace) : all;
  if (workspace && targets.length === 0) return (io.say(`unknown workspace: ${workspace}`), 1);
  let code = 0;

  if (action === "status") {
    if (!which || which === "claude") {
      io.say(`claude host default: ${config.hosts.claude ? "on" : "off"}`);
      for (const w of targets) {
        const loaded = await jobLoaded(ctx, claudeLabel(w.id));
        io.say(`  ${w.id}: ${w.hosts?.claude ? "on" : "off"}, ${loaded ? "loaded" : "not loaded"}${notTrusted(ctx, w.id) ? " (exited: Workspace not trusted)" : ""}`);
      }
    }
    if (!which || which === "agy") {
      const r = await ctx.runner.run("agy", ["remote-control", "status"], { timeoutMs: 20_000 });
      io.say(`agy host default: ${config.hosts.agy ? "on" : "off"}`);
      for (const w of targets) io.say(`  ${w.id}: ${w.hosts?.agy ? "on" : "off"}`);
      io.say(`agy host: ${r.notFound ? "agy not installed" : (r.stdout.trim() || r.stderr.trim() || `exit ${r.code}`)}`);
    }
    return 0;
  }

  const on = action === "enable";
  // Without --workspace only the machine default changes; with it, that workspace changes (and the default stays).
  const scope = workspace ? targets : [];
  if (!which || which === "claude") {
    if (!workspace) config.hosts.claude = on;
    for (const w of scope) {
      await saveHosts(ctx, w, { claude: on });
      if (on) {
        const r = await enableClaudeHost(ctx, entryOf(w), config);
        io.say(r.message);
        if (!r.ok) code = 1;
      } else {
        io.say(`${w.id}: ${(await disableClaudeHost(ctx, w.id)) ? "claude host removed" : "no claude host"}`);
      }
    }
  }
  if (!which || which === "agy") {
    if (!workspace) config.hosts.agy = on;
    for (const w of scope) {
      await saveHosts(ctx, w, { agy: on });
      if (on) {
        const err = trustForAgy(ctx, w.folder);
        if (err) (io.say(err), (code = 1));
      }
    }
    // One agy daemon per machine: start it when any workspace wants it, stop it when none does.
    const wanted = on || listWorkspaces(ctx).some((w) => w.hosts?.agy);
    if (workspace && (on || !wanted)) {
      const args = on ? ["remote-control", "start", "--name", ctx.hostname] : ["remote-control", "stop"];
      const r = await ctx.runner.run("agy", args, { timeoutMs: 60_000 });
      if (r.notFound) (io.say("agy is not installed"), (code = 1));
      else {
        io.say(`agy host ${on ? "start" : "stop"}: ${r.code === 0 ? "ok" : (r.stderr.trim() || `exit ${r.code}`)}`);
        if (r.code !== 0) code = 1;
      }
    }
  }
  writeConfig(ctx.paths, config);
  return code;
}
