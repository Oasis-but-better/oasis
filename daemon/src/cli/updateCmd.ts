// `oasis update`: tools, agents, skills, then Oasis itself (restarting the daemon when it ran). Every step runs; a failed step makes the exit code 1.
// `oasis update --schedule on|off` installs or removes the daily LaunchAgent `dev.oasis.update`.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { flagStr } from "./args.ts";
import type { Args } from "./args.ts";
import { readConfig, skillsRepoPath } from "./config.ts";
import { daemonRunning, restartDaemon } from "./daemonctl.ts";
import type { CliContext } from "./context.ts";
import { GH_FIX, gitNet, noPromptEnv } from "./gitNet.ts";
import { healPlists, installJob, jobEnv, removeJob } from "./launchd.ts";
import { runTool } from "./runner.ts";
import { LAUNCHD_LABEL, UPDATE_LABEL } from "./paths.ts";
import { SKILLS_REPO_SLUG } from "./setup.ts";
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
  const warned: string[] = [];
  for (const [kind, names] of [["--formula", BREW_FORMULAE], ["--cask", BREW_CASKS]] as const) {
    for (const n of names) {
      if ((await runner.run("brew", ["list", kind, n])).code !== 0) continue;
      if (kind === "--cask") ctx.io.say(`brew: upgrading ${n} may ask for your password (sudo), because its installer needs admin rights`);
      const r = await runner.run("brew", ["upgrade", kind, n]);
      if (r.code === 0) done.push(n);
      else if (kind === "--formula" && /link step/i.test(r.stderr) && (await upgradedAndLinked(ctx, n))) warned.push(n);
      else failed.push(`${n} (${tail(r.stderr)})`);
    }
  }
  if (failed.length > 0) return { ok: false, message: `brew upgrade failed: ${failed.join("; ")}` };
  const hint = warned.map((n) => `warning: ${n} upgraded, but brew could not link all files. Fix: brew link --overwrite ${n}`);
  const base = `brew: ${done.length > 0 ? `upgraded ${done.join(", ")}` : warned.length > 0 ? "" : "nothing installed to upgrade"}`.trim();
  return { ok: true, message: [base === "brew:" ? "" : base, ...hint].filter(Boolean).join("\n") };
}

/** The upgrade installed the new version and `<prefix>/bin/<formula>` resolves: only the link step had trouble. */
async function upgradedAndLinked(ctx: CliContext, name: string): Promise<boolean> {
  const outdated = await ctx.runner.run("brew", ["outdated", "--formula", name]);
  if (outdated.code !== 0 || outdated.stdout.trim() !== "") return false;
  const prefix = await ctx.runner.run("brew", ["--prefix"]);
  const dir = prefix.stdout.trim();
  if (prefix.code !== 0 || !dir) return false;
  return existsSync(join(dir, "bin", name));
}

async function cliStep(ctx: CliContext, bin: string): Promise<{ ok: boolean; message: string }> {
  const r = await runTool(ctx.runner, ctx.paths.userHome, bin, ["update"]);
  if (r.notFound) return { ok: true, message: `${bin}: not installed, skipped` };
  return r.code === 0 ? { ok: true, message: `${bin}: ${tail(r.stdout) || "updated"}` } : { ok: false, message: `${bin} update failed: ${tail(r.stderr || r.stdout)}` };
}

const AUTH_FAILURE = /authenticat|credential|invalid username|token|password|terminal prompts disabled|permission denied|could not read username|\b40[13]\b/i;

/** Pull the skills repo, then link. A missing repo is cloned when gh is signed in; a folder that is not a git repo is left alone. */
async function skillsStep(ctx: CliContext): Promise<{ ok: boolean; message: string }> {
  const repo = skillsRepoPath(ctx.paths, readConfig(ctx.paths));
  let verb = "pulled";
  if (!existsSync(repo)) {
    if ((await ctx.runner.run("gh", ["auth", "status"], { timeoutMs: 15_000 })).code !== 0) return { ok: false, message: `skills: no repo at ${repo}. Run: gh auth login, then oasis update` };
    const c = await ctx.runner.run("gh", ["repo", "clone", SKILLS_REPO_SLUG, repo], { timeoutMs: 5 * 60_000, env: noPromptEnv(ctx.env) });
    if (c.code !== 0) return { ok: false, message: `skills: clone of ${SKILLS_REPO_SLUG} to ${repo} failed: ${tail(c.stderr || c.stdout)}` };
    verb = "cloned";
  } else if (!existsSync(join(repo, ".git"))) {
    return { ok: false, message: `skills: ${repo} exists but is not a git repo. Move it aside or set skillsRepo in ${ctx.paths.configFile}, then run oasis update` };
  } else {
    const pull = await gitNet(ctx, ["-C", repo, "pull", "--ff-only"]);
    if (pull.code !== 0) {
      const why = tail(pull.stderr || pull.stdout);
      return { ok: false, message: `skills: git pull failed: ${why}${AUTH_FAILURE.test(why) ? `. ${GH_FIX}` : ""}` };
    }
  }
  const link = await runSkills(ctx, { repo, quiet: true });
  return link.code === 0 ? { ok: true, message: `skills: ${verb} and linked` } : { ok: false, message: `skills: link failed: ${tail(link.output)}` };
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
    ["jobs", async () => ({ ok: true, message: (await healPlists(ctx)).map((l) => `job: repointed ${l}`).join("\n") })],
    ["claude", () => cliStep(ctx, "claude")],
    ["agy", () => cliStep(ctx, "agy")],
    ["skills", () => skillsStep(ctx)],
    ["oasis", () => updateSelf(ctx, { ...(ref ? { ref } : {}), noFetch: args.flags.has("--no-fetch"), restart: () => restartDaemon(ctx), isRunning: () => daemonRunning(ctx) })],
  ];
}

/** `oasis update --finish [--restart]` (hidden): the new build's half of an update. The old CLI swaps the symlink, then runs this
 *  with the new code, so a bug in heal or restart is fixed by the build that carries the fix. Ends with `finish: ok|failed <message>`. */
async function runFinish(ctx: CliContext, args: Args): Promise<number> {
  try {
    // With --restart, restartDaemon reloads the daemon job from the healed plist: no reload here, no second one there.
    const healed = await healPlists(ctx, args.flags.has("--restart") ? { skipReload: [LAUNCHD_LABEL] } : {});
    for (const l of healed) ctx.io.say(`job: repointed ${l}`);
    if (args.flags.has("--restart")) {
      const r = await restartDaemon(ctx);
      ctx.io.say(`finish: ${r.ok ? "ok" : "failed"} ${r.message}`);
      return r.ok ? 0 : 1;
    }
    ctx.io.say(`finish: ok ${healed.length === 0 ? "no jobs to heal" : `${healed.length} job${healed.length === 1 ? "" : "s"} healed`}`);
    return 0;
  } catch (e) {
    ctx.io.say(`finish: failed ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

export async function runUpdate(ctx: CliContext, args: Args): Promise<number> {
  if (args.flags.has("--finish")) return runFinish(ctx, args);
  if (args.flags.has("--schedule")) return schedule(ctx, flagStr(args, "--schedule"));
  let code = 0;
  for (const [, run] of updateSteps(ctx, args)) {
    const r = await run();
    if (r.message) ctx.io.say(r.message);
    if (!r.ok) code = 1;
  }
  return code;
}
