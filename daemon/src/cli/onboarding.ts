// `oasis setup`: short terminal onboarding on a Mac that is not set up yet.
// Checks tools, stores provider keys in the Keychain, makes the folders, explains the Tailscale link to the iPhone, offers autostart.
// Keys are read without echo, written through `security -i`, and never printed.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { CheckResult } from "./checks.ts";
import { blockingFailures, runChecks } from "./checks.ts";
import type { CliContext } from "./context.ts";
import { daemonRunning, startDaemon, stopDaemon } from "./daemonctl.ts";
import { hasKey, PROVIDER_KEYS, setKey } from "./keychain.ts";
import { autostartOn } from "./launchd.ts";
import { tailnetStep } from "./tailnetStep.ts";
import { installVault, vaultDirOf } from "./vaultSetup.ts";
import { missingSkills, SKILLS_SETUP_HINT } from "../skills/skills.ts";
import { powerWarnings } from "../daemon/readiness.ts";

export const BANNER = String.raw`
   ___   _   ___ ___ ___
  / _ \ /_\ / __|_ _/ __|
 | (_) / _ \\__ \| |\__ \
  \___/_/ \_\___/___|___/
  Oasis daemon setup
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

  io.say("1/5  Checking this Mac");
  const results = await runChecks(runner);
  for (const r of results) for (const l of formatCheck(r)) io.say(l);
  const blockers = blockingFailures(results);
  if (blockers.length > 0) {
    io.say();
    io.say(`Setup stopped: fix ${blockers.map((b) => b.label).join(", ")}, then run: oasis setup`);
    return false;
  }

  io.say();
  io.say("2/5  Folders");
  for (const dir of [paths.root, paths.data, paths.logs, paths.workspaces]) mkdirSync(dir, { recursive: true });
  io.say(`     ${paths.root}  (data, database, logs)`);
  io.say(`     ${paths.workspaces}  (workspaces)`);
  const vault = await installVault(ctx, vaultDirOf(ctx.entry));
  io.say(`     vault: ${vault.message}`);
  io.say(`     skills: ${missingSkills().length === 0 ? "ready in ~/.agents/skills" : `missing in ~/.agents/skills. ${SKILLS_SETUP_HINT}`}`);

  io.say();
  io.say("3/5  Provider keys (macOS Keychain; input is hidden)");
  for (const key of PROVIDER_KEYS) {
    if (await hasKey(runner, key.account)) {
      io.say(`     ${key.account}: stored`);
      continue;
    }
    const value = (await io.askSecret(`     ${key.label} (Enter to skip): `)).trim();
    if (value === "") {
      io.say(`     ${key.account}: skipped`);
    } else {
      io.say(`     ${key.account}: ${(await setKey(runner, key.account, value)) ? "saved to Keychain" : "could not save to Keychain"}`);
    }
  }

  io.say();
  io.say("4/5  Autostart");
  if (await io.confirm("     Start Oasis at login and restart it after a crash?", true)) {
    if (daemonRunning(ctx)) await stopDaemon(ctx);
    const r = await autostartOn(ctx);
    io.say(`     ${r.message}`);
  } else {
    const r = await startDaemon(ctx);
    io.say(`     daemon: ${r.message}`);
  }

  io.say();
  io.say("5/5  Tailscale (the link to the iPhone)");
  for (;;) {
    const t = await tailnetStep(runner);
    for (const l of t.lines) io.say(`     ${l}`);
    if (t.ok) break;
    if (!(await io.confirm("     Check again?", true))) {
      io.say("     Later: run oasis setup again.");
      break;
    }
  }

  // A Mac that runs 24/7 must not sleep or stay down after a power cut. Hints only: these need sudo.
  const power = await powerWarnings(runner);
  if (power.length > 0) {
    io.say();
    io.say("Power settings for a Mac that runs 24/7:");
    for (const c of power) io.say(`     ${c.title}: ${c.detail}\n       ${c.hint ?? ""}`);
  }

  writeFileSync(paths.setupFile, JSON.stringify({ completedAt: ctx.clock.now().toISOString(), version: ctx.version }, null, 2) + "\n");
  io.say();
  io.say("Done. Run `oasis status` any time.");
  return true;
}
