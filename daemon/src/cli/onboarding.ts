// `oasis setup`: short terminal onboarding on a Mac that is not set up yet.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { CheckResult } from "./checks.ts";
import { blockingFailures, runChecks } from "./checks.ts";
import type { CliContext } from "./context.ts";
import { daemonRunning, portOf, startDaemon, stopDaemon } from "./daemonctl.ts";
import { autostartOn } from "./launchd.ts";
import { tailnetStep } from "./tailnetStep.ts";
import { missingSkills, SKILLS_SETUP_HINT } from "../skills/skills.ts";
import { powerWarnings } from "../daemon/readiness.ts";

export const BANNER = String.raw`
   ___   _   ___ ___ ___
  / _ \ /_\ / __|_ _/ __|
 | (_) / _ \\__ \| |\__ \
  \___/_/ \_\___/___|___/
  Oasis setup
`;

const MARK: Record<CheckResult["status"], string> = { ok: "[ ok ]", missing: "[miss]", warn: "[warn]", unknown: "[ ?? ]" };

export function isSetUp(ctx: CliContext): boolean {
  return existsSync(ctx.paths.setupFile);
}

export function formatCheck(r: CheckResult): string[] {
  const lines = [`${MARK[r.status]} ${r.label.padEnd(12)} ${r.detail}`];
  if (r.hint && r.status !== "ok") lines.push(`       ${r.hint}`);
  return lines;
}

/** Returns true when setup finished. False when a required tool is missing. */
export async function runOnboarding(ctx: CliContext): Promise<boolean> {
  const { io, paths, runner } = ctx;
  io.say(BANNER);

  io.say("1/4  Checking this Mac");
  const results = await runChecks(runner);
  for (const r of results) for (const l of formatCheck(r)) io.say(l);
  const blockers = blockingFailures(results);
  if (blockers.length > 0) {
    io.say();
    io.say(`Setup stopped: fix ${blockers.map((b) => b.label).join(", ")}, then run: oasis setup`);
    return false;
  }

  io.say();
  io.say("2/4  Workspace Home & skills");
  for (const dir of [paths.root, paths.data, paths.logs, paths.workspaces]) mkdirSync(dir, { recursive: true });
  io.say(`     ${paths.root}  (data, database, logs)`);
  io.say(`     ${paths.workspaces}  (Workspace Home)`);
  io.say(`     agent-kit: ${missingSkills().length === 0 ? "ready in ~/.agents/skills" : `not installed. ${SKILLS_SETUP_HINT}`}`);

  io.say();
  io.say("3/4  Autostart");
  if (await io.confirm("     Start Oasis at login and restart it after a crash?", true)) {
    if (daemonRunning(ctx)) await stopDaemon(ctx);
    const r = await autostartOn(ctx);
    io.say(`     ${r.message}`);
  } else {
    const r = await startDaemon(ctx);
    io.say(`     daemon: ${r.message}`);
  }

  io.say();
  io.say("4/4  Tailscale (connect from iPhone)");
  for (;;) {
    const t = await tailnetStep(runner, portOf(ctx));
    for (const l of t.lines) io.say(`     ${l}`);
    if (t.qr) {
      io.say();
      for (const line of t.qr) io.say(`     ${line}`);
    }
    if (t.ok) break;
    if (!(await io.confirm("     Check again?", true))) {
      io.say("     Later: run oasis setup again.");
      break;
    }
  }

  const power = await powerWarnings(runner);
  if (power.length > 0) {
    io.say();
    io.say("Power settings for a Mac that runs 24/7:");
    for (const c of power) io.say(`     ${c.title}: ${c.detail}\n       ${c.hint ?? ""}`);
  }

  writeFileSync(paths.setupFile, JSON.stringify({ completedAt: ctx.clock.now().toISOString(), version: ctx.version }, null, 2) + "\n");
  io.say();
  io.say("Done. Run `oasis status` or `oasis pair` any time.");
  return true;
}
