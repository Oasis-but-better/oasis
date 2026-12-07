// `oasis update`: tools, agents, skills, then Oasis itself (restarting the daemon when it ran). Every step runs; a failed step makes the exit code 1.
// `oasis update --schedule on|off` installs or removes the daily LaunchAgent `dev.oasis.update`.

import { join } from "node:path";
import { flagStr } from "./args.ts";
import type { Args } from "./args.ts";
import { readConfig, skillsRepoPath } from "./config.ts";
import { daemonRunning, restartDaemon } from "./daemonctl.ts";
import type { CliContext } from "./context.ts";
import { installJob, jobEnv, removeJob } from "./launchd.ts";
import { UPDATE_LABEL } from "./paths.ts";
import { runSkills } from "./skillsCmd.ts";
import { cliEntry } from "./slots.ts";
import { updateSelf } from "./update.ts";

export const BREW_FORMULAE = ["node", "git", "gh"] as const;
export const BREW_CASKS = ["tailscale"] as const;

const tail = (s: string) => s.trim().split("\n").slice(-2).join(" | ");

async function brewStep(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  const { runner } = ctx;
  if ((await runner.run("brew", ["--version"])).notFound) return { ok: true, message: "brew: not installed, skipped" };
  const failed: string[] = [];
  const done: string[] = [];
  for (const [kind, names] of [["--formula", BREW_FORMULAE], ["--cask", BREW_CASKS]] as const) {
    for (const n of names) {
      if ((await runner.run("brew", ["list", kind, n])).code !== 0) continue;
      const r = await runner.run("brew", ["upgrade", kind, n]);
      (r.code === 0 ? done : failed).push(r.code === 0 ? n : `${n} (${tail(r.stderr)})`);
    }
  }
  return failed.length > 0 ? { ok: false, message: `brew upgrade failed: ${failed.join("; ")}` } : { ok: true, message: `brew: ${done.length > 0 ? `upgraded ${done.join(", ")}` : "nothing installed to upgrade"}` };
}

async function cliStep(ctx: CliContext, bin: string): Promise<{ ok: boolean; message: string }> {
  const r = await ctx.runner.run(bin, ["update"]);
  if (r.notFound) return { ok: true, message: `${bin}: not installed, skipped` };
  return r.code === 0 ? { ok: true, message: `${bin}: ${tail(r.stdout) || "updated"}` } : { ok: false, message: `${bin} update failed: ${tail(r.stderr || r.stdout)}` };
}

async function skillsStep(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  const repo = skillsRepoPath(ctx.paths, readConfig(ctx.paths));
  const pull = await ctx.runner.run("git", ["-C", repo, "pull", "--ff-only"]);
  if (pull.code !== 0) return { ok: false, message: `skills: git pull failed: ${tail(pull.stderr || pull.stdout)}` };
  const link = await runSkills(ctx, { repo, quiet: true });
  return link.code === 0 ? { ok: true, message: "skills: pulled and linked" } : { ok: false, message: `skills: link failed: ${tail(link.output)}` };
}

async function schedule(ctx: CliContext, mode: string | undefined): Promise<number> {
  const file = join(ctx.paths.launchAgents, `${UPDATE_LABEL}.plist`);
  if (mode === "off") {
    ctx.io.say((await removeJob(ctx, file, UPDATE_LABEL)) ? "daily update off" : "daily update was not on");
    return 0;
  }
  if (mode !== "on") return (ctx.io.say("usage: oasis update --schedule on|off"), 1);
  const r = await installJob(ctx, file, {
    label: UPDATE_LABEL,
    args: [ctx.nodePath, cliEntry(ctx), "update"],
    logFile: join(ctx.paths.logs, "update.log"),
    env: jobEnv(ctx),
    startCalendar: { hour: 4, minute: 0 },
  });
  ctx.io.say(r.ok ? "daily update on (04:00)" : r.message);
  return r.ok ? 0 : 1;
}

/** The update steps in order: brew, claude, agy, skills, oasis. The TUI runs them one by one to show progress. */
export function updateSteps(ctx: CliContext, args: Args): [string, () => Promise<{ ok: boolean; message: string }>][] {
  const ref = flagStr(args, "--ref");
  return [
    ["brew", () => brewStep(ctx)],
    ["claude", () => cliStep(ctx, "claude")],
    ["agy", () => cliStep(ctx, "agy")],
    ["skills", () => skillsStep(ctx)],
    ["oasis", () => updateSelf(ctx, { ...(ref ? { ref } : {}), noFetch: args.flags.has("--no-fetch"), restart: () => restartDaemon(ctx), isRunning: () => daemonRunning(ctx) })],
  ];
}

export async function runUpdate(ctx: CliContext, args: Args): Promise<number> {
  if (args.flags.has("--schedule")) return schedule(ctx, flagStr(args, "--schedule"));
  let code = 0;
  for (const [, run] of updateSteps(ctx, args)) {
    const r = await run();
    ctx.io.say(r.message);
    if (!r.ok) code = 1;
  }
  return code;
}
