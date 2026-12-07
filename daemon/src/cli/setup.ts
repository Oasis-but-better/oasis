// `oasis setup`: install and check the tools, link skills, write config, offer the power profile and agent hosts.
// Plain prompts. Safe to rerun: every step checks first.

import { existsSync, mkdirSync } from "node:fs";
import type { CheckResult } from "./checks.ts";
import { blockingFailures, fixesFor, runChecks } from "./checks.ts";
import { defaultConfig, readConfig, skillsRepoPath, workspacesRoot, writeConfig } from "./config.ts";
import type { CliContext } from "./context.ts";
import { enableClaudeHost, ensureAgyRunning, entryOf, trustForAgy } from "./hosts.ts";
import { listWorkspaces } from "./wsStore.ts";
import { autostartOn } from "./launchd.ts";
import { daemonRunning, startDaemon, stopDaemon } from "./daemonctl.ts";
import { defaultProfile, PROFILES, profilePolicy, readState, writePolicy } from "./power.ts";
import type { Profile } from "./power.ts";
import { runSkills } from "./skillsCmd.ts";

export const SKILLS_REPO_SLUG = "Oasis-but-better/skills";

const MARK: Record<CheckResult["status"], string> = { ok: "[ ok ]", missing: "[miss]", warn: "[warn]" };

export function formatCheck(r: CheckResult): string[] {
  const lines = [`${MARK[r.status]} ${r.label.padEnd(12)} ${r.detail}`];
  if (r.hint && r.status !== "ok") lines.push(`       ${r.hint}`);
  return lines;
}

/** What one setup run carries between steps: the tool checks of step 1, used by the skills and hosts steps. */
export interface SetupRun {
  results?: CheckResult[];
}

export interface SetupStep {
  id: "tools" | "config" | "skills" | "daemon" | "power" | "hosts";
  title: string;
  /** False stops setup (a required tool is missing). */
  run(ctx: CliContext, run: SetupRun): Promise<boolean>;
}

/** The checks of this run; a step run on its own (the TUI) checks first. */
async function checksOf(ctx: CliContext, run: SetupRun): Promise<CheckResult[]> {
  return (run.results ??= await runChecks(ctx.runner, undefined, ctx.paths.userHome));
}

async function toolsStep(ctx: CliContext, run: SetupRun): Promise<boolean> {
  const { io, runner } = ctx;
  let results = await runChecks(runner, undefined, ctx.paths.userHome);
  for (const r of results) for (const l of formatCheck(r)) io.say(l);
  let ranFix = false;
  for (const fix of fixesFor(results)) {
    if (!(await io.confirm(`     ${fix.label}?`, true))) continue;
    const r = await runner.run(fix.cmd, fix.args, { timeoutMs: fix.timeoutMs ?? 10 * 60_000, ...(fix.interactive ? { inherit: true } : {}) });
    if (r.code === 0) io.say(`     ${fix.id}: done`);
    else {
      io.say(`     ${fix.id}: failed (exit ${r.code})`);
      for (const l of `${r.stdout}\n${r.stderr}`.trim().split("\n").filter(Boolean).slice(-5)) io.say(`       ${l}`);
    }
    ranFix = true;
  }
  if (ranFix) {
    io.say("     Checking again");
    results = await runChecks(runner, undefined, ctx.paths.userHome);
    for (const r of results.filter((x) => x.status !== "ok")) for (const l of formatCheck(r)) io.say(l);
  }
  run.results = results;
  const blockers = blockingFailures(results);
  if (blockers.length > 0) {
    io.say();
    io.say(`Setup stopped: fix ${blockers.map((b) => b.label).join(", ")}, then run: oasis setup`);
    return false;
  }
  return true;
}

async function configStep(ctx: CliContext): Promise<boolean> {
  const { io, paths } = ctx;
  const config = existsSync(paths.configFile) ? readConfig(paths) : defaultConfig();
  mkdirSync(paths.logs, { recursive: true });
  mkdirSync(workspacesRoot(paths, config), { recursive: true });
  writeConfig(paths, config);
  io.say(`     ${paths.configFile}`);
  io.say(`     workspaces: ${workspacesRoot(paths, config)}`);
  return true;
}

async function skillsStep(ctx: CliContext, run: SetupRun): Promise<boolean> {
  const { io, paths, runner } = ctx;
  const repo = skillsRepoPath(paths, readConfig(paths));
  if (!existsSync(repo) && (await checksOf(ctx, run)).find((r) => r.id === "gh")?.status === "ok" && (await io.confirm(`     Clone ${SKILLS_REPO_SLUG} to ${repo}?`, true))) {
    const r = await runner.run("gh", ["repo", "clone", SKILLS_REPO_SLUG, repo], { timeoutMs: 5 * 60_000 });
    if (r.code !== 0) io.say(`     clone failed: ${(r.stderr.trim() || `exit ${r.code}`).split("\n").slice(-1)[0]}`);
  }
  if (existsSync(repo)) {
    const r = await runSkills(ctx, { repo, quiet: true });
    io.say(r.code === 0 ? `     skills linked from ${repo}` : `     skills link failed: ${r.output.split("\n").slice(-1)[0]}`);
  } else {
    io.say(`     no skills repo at ${repo}; clone it there, then run: oasis skills`);
  }
  return true;
}

async function daemonStep(ctx: CliContext): Promise<boolean> {
  const { io } = ctx;
  if (await io.confirm("     Start the Oasis daemon at login and restart it after a crash?", true)) {
    if (daemonRunning(ctx)) await stopDaemon(ctx);
    io.say(`     ${(await autostartOn(ctx)).message}`);
  } else io.say(`     daemon: ${(await startDaemon(ctx)).message}`);
  return true;
}

async function powerStep(ctx: CliContext): Promise<boolean> {
  const { io, paths, runner } = ctx;
  const kind = (await readState(runner)).kind;
  const fallback = defaultProfile(kind);
  io.say(`     This Mac is a ${kind}. Profiles: ${PROFILES.join(", ")}. server: awake on power, laptop: macOS defaults, always: never sleeps.`);
  const answer = (await io.ask(`     Profile [${fallback}], or "skip": `)).trim().toLowerCase();
  if (answer !== "skip") {
    const profile = (answer === "" ? fallback : answer) as Profile;
    if (PROFILES.includes(profile)) {
      writePolicy(paths, profilePolicy(profile), ctx.env);
      io.say(`     power policy saved: ${profile}`);
      io.say("     Apply it with: sudo oasis power install");
    } else io.say(`     unknown profile "${answer}"; skipped. Later: oasis power set <profile>`);
  }
  return true;
}

async function hostsStep(ctx: CliContext, run: SetupRun): Promise<boolean> {
  const { io, paths } = ctx;
  const results = await checksOf(ctx, run);
  const status = (id: string) => results.find((r) => r.id === id)?.status;
  const next = readConfig(paths);
  const hostStep = async (id: "claude" | "agy", name: string, loginCmd: string): Promise<void> => {
    const st = status(id);
    if (st === "missing" || st === undefined) return void io.say(`     ${name} is not installed; skipped. Later: oasis setup`);
    if (st !== "ok") io.say(`     ${name} is not signed in. Sign in yourself: ${loginCmd}`);
    next.hosts[id] = await io.confirm(`     Turn on the ${name} remote-control host for new workspaces by default?`, next.hosts[id] || st === "ok");
    if (st !== "ok") return void (next.hosts[id] && io.say(`     Saved as default. After signing in, run: oasis hosts enable ${id}`));
    // The choice per workspace lives in the store; setup only brings back the hosts that workspaces already want.
    if (id === "claude") {
      for (const w of listWorkspaces(ctx).filter((x) => x.hosts?.claude)) io.say(`     ${(await enableClaudeHost(ctx, entryOf(w), next)).message}`);
    } else {
      const wanted = listWorkspaces(ctx).filter((x) => x.hosts?.agy);
      for (const w of wanted) trustForAgy(ctx, w.folder);
      if (wanted.length > 0) io.say(`     ${(await ensureAgyRunning(ctx)).message}`);
    }
  };
  await hostStep("claude", "Claude Code", "claude auth login");
  await hostStep("agy", "Antigravity", "agy");
  writeConfig(paths, next);
  return true;
}

/** The six steps, in order. `oasis setup` runs them all; the TUI runs any one. */
export const SETUP_STEPS: readonly SetupStep[] = [
  { id: "tools", title: "Tools", run: toolsStep },
  { id: "config", title: "Config", run: configStep },
  { id: "skills", title: "Skills", run: skillsStep },
  { id: "daemon", title: "Daemon (the iPhone app connects to it)", run: daemonStep },
  { id: "power", title: "Power", run: powerStep },
  { id: "hosts", title: "Agent hosts (start sessions from your phone)", run: hostsStep },
];

/** Returns true when setup finished. False when a required tool is missing. */
export async function runSetup(ctx: CliContext): Promise<boolean> {
  const { io } = ctx;
  io.say("Oasis setup");
  const run: SetupRun = {};
  for (const [i, step] of SETUP_STEPS.entries()) {
    io.say();
    io.say(`${i + 1}/${SETUP_STEPS.length}  ${step.title}`);
    if (!(await step.run(ctx, run))) return false;
  }

  io.say();
  io.say("Done. Pair your iPhone with: oasis pair. Check any time with: oasis doctor");
  return true;
}
