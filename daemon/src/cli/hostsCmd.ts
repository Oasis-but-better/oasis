// `oasis hosts` and the per-agent questions of `oasis workspace new|add`. The work itself is in `hosts.ts`.

import type { Args } from "./args.ts";
import { readConfig, writeConfig } from "./config.ts";
import type { Config } from "./config.ts";
import type { CliContext } from "./context.ts";
import { jobLoaded } from "./launchd.ts";
import { listWorkspaces, workspaceCommand } from "./wsStore.ts";
import { claudeLabel } from "./paths.ts";
import { notTrusted } from "./hosts.ts";
import { runTool } from "./runner.ts";

export interface HostChoice {
  claude: boolean;
  agy: boolean;
}

const HOST_NAMES = { claude: "Claude", agy: "Antigravity" } as const;
const QUESTIONS = { claude: "Run a Claude Code remote-control host for this workspace?", agy: "Offer this workspace to Antigravity remote control?" } as const;

/** Is the agent's CLI on this Mac (PATH or ~/.local/bin)? `--version` has no side effects. */
async function installed(ctx: CliContext, name: "claude" | "agy"): Promise<boolean> {
  return !(await runTool(ctx.runner, ctx.paths.userHome, name, ["--version"], { timeoutMs: 20_000 })).notFound;
}

export interface HostPlan extends HostChoice {
  /** Hosts left out before any question, each with its reason. */
  skipped: string[];
}

/**
 * Per agent: the flag when given (`--claude`/`--no-claude`), else ask, with `config.hosts` as the default answer.
 * An agent whose CLI is not installed is not asked about: it is skipped, with the reason in `skipped`.
 */
export async function resolveHostChoice(ctx: CliContext, args: Args, config: Config): Promise<HostPlan> {
  const skipped: string[] = [];
  const pick = async (name: "claude" | "agy"): Promise<boolean> => {
    if (args.flags.has(`--no-${name}`)) return false;
    if (args.flags.has(`--${name}`)) return true;
    if (!(await installed(ctx, name))) {
      skipped.push(`${HOST_NAMES[name]} host skipped: ${name} not installed (see Agents)`);
      return false;
    }
    return ctx.io.confirm(QUESTIONS[name], config.hosts[name]);
  };
  const claude = await pick("claude");
  const agy = await pick("agy");
  return { claude, agy, skipped };
}

/**
 * Turn the chosen hosts on for a workspace that already exists, one at a time.
 * A host that fails never undoes the workspace: it is a warning line.
 */
export async function applyHostChoice(ctx: CliContext, workspace: string, plan: HostPlan): Promise<void> {
  const { io } = ctx;
  for (const line of plan.skipped) io.say(line);
  for (const name of ["claude", "agy"] as const) {
    if (!plan[name]) continue;
    const r = await workspaceCommand(ctx, "workspace.update", { workspace, hosts: { [name]: true } });
    if (r.ok) io.say(`${name} host on`);
    else io.say(`${HOST_NAMES[name]} host skipped: ${r.error ?? "workspace.update failed"}`);
  }
}

const USAGE = "usage: oasis hosts [status|enable|disable] [claude|agy] [--workspace <name>]\n  enable|disable without --workspace changes only the machine default in config";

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
        const loaded = await jobLoaded(ctx, claudeLabel(ctx.paths, w.id));
        io.say(`  ${w.id}: ${w.hosts?.claude ? "on" : "off"}, ${loaded ? "loaded" : "not loaded"}${notTrusted(ctx, w.id) ? " (exited: Workspace not trusted)" : ""}`);
      }
    }
    if (!which || which === "agy") {
      const r = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "status"], { timeoutMs: 20_000 });
      io.say(`agy host default: ${config.hosts.agy ? "on" : "off"}`);
      for (const w of targets) io.say(`  ${w.id}: ${w.hosts?.agy ? "on" : "off"}`);
      io.say(`agy host: ${r.notFound ? "agy not installed" : (r.stdout.trim() || r.stderr.trim() || `exit ${r.code}`)}`);
    }
    return 0;
  }

  const on = action === "enable";
  // Without --workspace only the machine default changes; with it, that workspace changes (and the default stays).
  if (!workspace) {
    if (!which || which === "claude") config.hosts.claude = on;
    if (!which || which === "agy") config.hosts.agy = on;
  } else {
    // The daemon's `workspace.update` does the work: the same code the app uses.
    const hosts = { ...(!which || which === "claude" ? { claude: on } : {}), ...(!which || which === "agy" ? { agy: on } : {}) };
    for (const w of targets) {
      const r = await workspaceCommand(ctx, "workspace.update", { workspace: w.id, hosts });
      if (r.ok) io.say(`${w.id}: ${Object.keys(hosts).join(" and ")} host ${on ? "on" : "off"}`);
      else (io.say(`${w.id}: ${r.error ?? "workspace.update failed"}`), (code = 1));
    }
  }
  writeConfig(ctx.paths, config);
  return code;
}
