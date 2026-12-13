// The agents' own remote-control hosts. Claude: one LaunchAgent per workspace. Antigravity: `agy remote-control`,
// one per machine, which installs its own LaunchAgent. `createHostsControl` is the one implementation the CLI
// and the daemon share (workspace.create|update|archive|delete call it).

import { closeSync, existsSync, openSync, readSync, fstatSync } from "node:fs";
import { join } from "node:path";
import type { MachineHostStatus, Workspace, WorkspaceHostStatus } from "../contract/index.ts";
import type { HostServing, HostsControl, HostsStatusResult, OpenSessionResult } from "../workspace/hostsControl.ts";
import type { Config } from "./config.ts";
import { DEFAULT_PERMISSION_MODE, readConfig, skillsRepoPath } from "./config.ts";
import type { CliContext } from "./context.ts";
import { installJob, jobEnv, removeJob } from "./launchd.ts";
import type { PlistSpec } from "./launchd.ts";
import { claudeLabel } from "./paths.ts";
import { runTool } from "./runner.ts";
import { allowClaudeAdditionalDir, trustAgyWorkspace, trustClaudeWorkspace } from "./trust.ts";

/** What a host needs to know about a workspace: its id (the job name), folder and repo folders. */
export interface WorkspaceEntry {
  name: string;
  path: string;
  /** Repo folders. Exactly one: the host runs there, in worktree mode. */
  repos?: string[];
}

export const entryOf = (w: Workspace): WorkspaceEntry => ({ name: w.id, path: w.folder, repos: w.repos.map((r) => r.path) });

/** Where the Claude host runs and how it spawns sessions. */
export function claudePlacement(ws: WorkspaceEntry): { dir: string; spawn: "worktree" | "same-dir" } {
  return ws.repos?.length === 1 ? { dir: ws.repos[0]!, spawn: "worktree" } : { dir: ws.path, spawn: "same-dir" };
}

const plistFile = (ctx: CliContext, workspace: string) => join(ctx.paths.launchAgents, `${claudeLabel(ctx.paths, workspace)}.plist`);
const logFile = (ctx: CliContext, workspace: string) => join(ctx.paths.logs, `claude-${workspace}.log`);

export function claudeHostSpec(ctx: CliContext, ws: WorkspaceEntry, config: Config): PlistSpec {
  const { dir, spawn } = claudePlacement(ws);
  return {
    label: claudeLabel(ctx.paths, ws.name),
    args: ["/usr/bin/env", "claude", "remote-control", "--name", ws.name, "--spawn", spawn, "--permission-mode", config.claudePermissionMode ?? DEFAULT_PERMISSION_MODE],
    workingDirectory: dir,
    runAtLoad: true,
    keepAlive: true,
    throttleInterval: 30,
    logFile: logFile(ctx, ws.name),
    env: jobEnv(ctx),
  };
}

/** Trust & allow the root skills repo across Claude and Antigravity so every session can use/edit it. */
export function trustSkillsForHosts(ctx: Pick<CliContext, "paths">, config: Config = readConfig(ctx.paths)): string[] {
  const skillsDir = skillsRepoPath(ctx.paths, config);
  if (!existsSync(skillsDir)) return [];
  const errors: string[] = [];
  for (const fn of [
    () => trustClaudeWorkspace(ctx.paths.claudeJson, skillsDir),
    () => allowClaudeAdditionalDir(ctx.paths.claudeSettings, skillsDir),
    () => trustAgyWorkspace(ctx.paths.agySettings, skillsDir),
  ]) {
    try { fn(); } catch (e) { errors.push((e as Error).message); }
  }
  return errors;
}

/** Mark the folder trusted, write the plist, load it. */
export async function enableClaudeHost(ctx: CliContext, ws: WorkspaceEntry, config: Config): Promise<{ ok: boolean; message: string }> {
  try {
    const { dir } = claudePlacement(ws);
    for (const p of new Set([ws.path, dir])) trustClaudeWorkspace(ctx.paths.claudeJson, p);
    const skillsDir = skillsRepoPath(ctx.paths, config);
    if (existsSync(skillsDir)) {
      trustClaudeWorkspace(ctx.paths.claudeJson, skillsDir);
      allowClaudeAdditionalDir(ctx.paths.claudeSettings, skillsDir);
    }
  } catch (e) {
    return { ok: false, message: `${ws.name}: ${(e as Error).message}` };
  }
  return installJob(ctx, plistFile(ctx, ws.name), claudeHostSpec(ctx, ws, config));
}

export async function disableClaudeHost(ctx: CliContext, workspace: string): Promise<boolean> {
  return removeJob(ctx, plistFile(ctx, workspace), claudeLabel(ctx.paths, workspace));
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

const AGY_DOWN = /not running|stopped|inactive/i;

/** Make sure the one agy daemon runs: start it when `status` says it does not. */
export async function ensureAgyRunning(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  const skillsDir = skillsRepoPath(ctx.paths, readConfig(ctx.paths));
  if (existsSync(skillsDir)) trustForAgy(ctx, skillsDir);
  const st = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "status"], { timeoutMs: 20_000 });
  if (st.notFound) return { ok: false, message: "agy is not installed" };
  if (st.code === 0 && !AGY_DOWN.test(st.stdout + st.stderr)) return { ok: true, message: "agy host running" };
  const r = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "start", "--name", ctx.hostname], { timeoutMs: 60_000 });
  return r.code === 0 ? { ok: true, message: "agy host started" } : { ok: false, message: `agy host start failed: ${r.stderr.trim() || `exit ${r.code}`}` };
}

/** The last `bytes` of a file as text; "" when it is missing. */
function tail(file: string, bytes: number): string {
  if (!existsSync(file)) return "";
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

// OSC sequences (hyperlinks, titles) and CSI sequences (colors, cursor).
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CLAUDE_URL = /https:\/\/claude\.ai\/code\?environment=[A-Za-z0-9_-]+/g;

/** The last session link a Claude host printed in its log, or undefined. Logs hold ANSI escapes. */
export function claudeHostUrl(log: string): string | undefined {
  return log.replace(ANSI, "").match(CLAUDE_URL)?.at(-1);
}

/** A host that exits with `Workspace not trusted` leaves the line in its log. */
export function notTrusted(ctx: CliContext, workspace: string): boolean {
  return /Workspace not trusted/.test(tail(logFile(ctx, workspace), 16_384).split("\n").slice(-50).join("\n"));
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function readAgyStatus(ctx: CliContext): Promise<{ running: boolean; instance?: string; notFound?: boolean }> {
  const r = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "status"], { timeoutMs: 20_000 });
  if (r.notFound) return { running: false, notFound: true };
  const text = `${r.stdout}\n${r.stderr}`;
  const instance = text.match(/Instance name:\s*(\S+)/i)?.[1];
  return { running: r.code === 0 && !AGY_DOWN.test(text), ...(instance ? { instance } : {}) };
}

/** Running job pids from one `launchctl list`: label to pid (`-` means loaded, not running). */
async function loadedJobs(ctx: CliContext): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const r = await ctx.runner.run("launchctl", ["list"], { timeoutMs: 10_000 });
  if (r.code !== 0) return out;
  for (const line of r.stdout.split("\n")) {
    const [pid, , label] = line.split("\t");
    if (label?.startsWith(`${ctx.paths.hostLabels}.claude.`)) out.set(label.trim(), /^\d+$/.test(pid ?? "") ? Number(pid) : null);
  }
  return out;
}

/** The hosts for one machine, over a CLI context. The CLI and the daemon both use it. */
export function createHostsControl(ctx: CliContext): HostsControl {
  // One host change at a time so launchctl/agy calls do not interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  return {
    setServing: (which, on, workspaces) =>
      serial(async () => {
        const config = readConfig(ctx.paths);
        if (which === "claude") {
          if (on) {
            const v = await runTool(ctx.runner, ctx.paths.userHome, "claude", ["--version"], { timeoutMs: 20_000 });
            if (v.notFound) throw new Error("claude is not installed");
            for (const w of workspaces) {
              if (w.archived) continue;
              const r = await enableClaudeHost(ctx, entryOf(w), config);
              if (!r.ok) throw new Error(r.message);
            }
          } else {
            for (const w of workspaces) await disableClaudeHost(ctx, w.id);
          }
          return;
        }
        if (on) {
          for (const w of workspaces) {
            if (w.archived) continue;
            const err = trustForAgy(ctx, w.folder);
            if (err) throw new Error(err);
          }
          const r = await ensureAgyRunning(ctx);
          if (!r.ok) throw new Error(r.message);
        } else {
          const r = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "stop"], { timeoutMs: 60_000 });
          if (!r.notFound && r.code !== 0) throw new Error(`agy host stop failed: ${r.stderr.trim() || `exit ${r.code}`}`);
        }
      }),

    syncWorkspace: (ws, serving) =>
      serial(async () => {
        if (ws.archived) return;
        const config = readConfig(ctx.paths);
        if (serving.claude) {
          const r = await enableClaudeHost(ctx, entryOf(ws), config);
          if (!r.ok) throw new Error(r.message);
        }
        if (serving.agy) {
          const err = trustForAgy(ctx, ws.folder);
          if (err) throw new Error(err);
          const r = await ensureAgyRunning(ctx);
          if (!r.ok) throw new Error(r.message);
        }
      }),

    removeWorkspace: (ws) =>
      serial(async () => {
        await disableClaudeHost(ctx, ws.id).catch(() => undefined);
      }),

    async openSession(ws, harness, serving, opts = {}): Promise<OpenSessionResult> {
      if (ws.archived) throw new Error("workspace is archived");
      if (harness === "agy") {
        if (!serving.agy) throw new Error("agy_not_served: Serve Antigravity is off");
        const err = trustForAgy(ctx, ws.folder);
        if (err) throw new Error(err);
        const r = await ensureAgyRunning(ctx);
        if (!r.ok) throw new Error(r.message);
        const st = await readAgyStatus(ctx);
        return {
          url: "https://antigravity.google.com",
          harness: "agy",
          ...(st.instance ? { instance: st.instance } : {}),
          folder: ws.folder,
          note: st.instance ? `Pick instance ${st.instance}, folder ${ws.folder}` : `Pick folder ${ws.folder}`,
        };
      }
      if (!serving.claude) throw new Error("claude_not_served: Serve Claude Code is off");
      const label = claudeLabel(ctx.paths, ws.id);
      const initialJobs = await loadedJobs(ctx);
      if (!initialJobs.has(label) || !existsSync(plistFile(ctx, ws.id))) {
        const config = readConfig(ctx.paths);
        const r = await enableClaudeHost(ctx, entryOf(ws), config);
        if (!r.ok) throw new Error(r.message);
      }
      const timeoutMs = opts.timeoutMs ?? 20_000;
      const pollMs = opts.pollMs ?? 400;
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const jobs = await loadedJobs(ctx);
        const pid = jobs.get(label);
        const running = typeof pid === "number";
        const log = tail(logFile(ctx, ws.id), 65_536);
        const url = running ? claudeHostUrl(log) : undefined;
        if (url) return { url, harness: "claude", folder: ws.folder };
        if (!running && notTrusted(ctx, ws.id)) throw new Error(`Workspace not trusted (see ${logFile(ctx, ws.id)})`);
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for Claude host URL (see ${logFile(ctx, ws.id)})`);
        await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
      }
    },

    async status(workspaces, serving: HostServing): Promise<HostsStatusResult> {
      const active = workspaces.filter((w) => !w.archived);
      const jobs = serving.claude && active.length > 0 ? await loadedJobs(ctx) : new Map<string, number | null>();
      const agy = serving.agy ? await readAgyStatus(ctx) : { running: false };
      const out: Record<string, WorkspaceHostStatus> = {};
      let claudeRunning = 0;
      for (const w of workspaces) {
        const on = serving.claude && !w.archived;
        const pid = jobs.get(claudeLabel(ctx.paths, w.id));
        const running = on && typeof pid === "number";
        if (running) claudeRunning++;
        const log = on ? tail(logFile(ctx, w.id), 65_536) : "";
        const url = running ? claudeHostUrl(log) : undefined;
        const error = on && !running ? (/Workspace not trusted/.test(log.split("\n").slice(-50).join("\n")) ? "Workspace not trusted" : pid === undefined ? "Host not loaded" : undefined) : undefined;
        const agyOn = serving.agy && !w.archived;
        out[w.id] = {
          claude: { on, running, ...(url ? { url } : {}), ...(error ? { error } : {}) },
          agy: { on: agyOn, running: agyOn && agy.running, ...(agyOn && agy.instance ? { instance: agy.instance } : {}) },
        };
      }
      const machine: MachineHostStatus = {
        claude: { on: serving.claude, running: claudeRunning, total: active.length },
        agy: { on: serving.agy, running: serving.agy && agy.running, ...(serving.agy && agy.instance ? { instance: agy.instance } : {}) },
      };
      return { workspaces: out, machine };
    },
  };
}
