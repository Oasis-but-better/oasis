// `oasis init`: @clack/prompts onboarding for npm installs — checks dependencies, offers fixes/setup,
// and verifies sandbox readiness (Seatbelt on macOS / Docker optional).

import * as clack from "@clack/prompts";
import { existsSync, mkdirSync } from "node:fs";
import type { CheckResult } from "./checks.ts";
import { fixesFor, runChecks } from "./checks.ts";
import { defaultConfig, readConfig, workspacesRoot, writeConfig } from "./config.ts";
import type { CliContext, Io } from "./context.ts";
import type { Runner } from "./runner.ts";
import { SETUP_STEPS, type SetupRun } from "./setup.ts";

function clackIo(): Io {
  return {
    say: (text = "") => {
      const trimmed = text.trim();
      if (trimmed) clack.log.message(trimmed);
    },
    async ask(q) {
      const res = await clack.text({ message: q.trim().replace(/:\s*$/, "") });
      if (clack.isCancel(res)) return "";
      return res;
    },
    async secret(q) {
      const res = await clack.password({ message: q.trim().replace(/:\s*$/, "") });
      if (clack.isCancel(res)) return "";
      return res;
    },
    async confirm(q, defaultYes = true) {
      const res = await clack.confirm({ message: q.trim(), initialValue: defaultYes });
      if (clack.isCancel(res)) return false;
      return res;
    },
  };
}

export interface InitDepCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  fixHint?: string;
}

export async function checkInitDeps(runner: Runner, platform: NodeJS.Platform = process.platform): Promise<{
  checks: CheckResult[];
  sandbox: InitDepCheck;
  docker: InitDepCheck;
}> {
  const checks = await runChecks(runner);
  const sb = platform === "darwin"
    ? await runner.run("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeoutMs: 5_000 })
    : { code: 1, stdout: "", stderr: "Seatbelt is macOS only", notFound: true };
  const dk = await runner.run("docker", ["info"], { timeoutMs: 10_000 });
  return {
    checks,
    sandbox: {
      id: "seatbelt",
      label: "Seatbelt (sandbox-exec)",
      ok: platform === "darwin" && sb.code === 0,
      detail: sb.code === 0 ? "available" : (sb.stderr.trim() || "unavailable"),
      ...(sb.code !== 0 ? { fixHint: "Use --sandbox docker or --sandbox no-sandbox" } : {}),
    },
    docker: {
      id: "docker",
      label: "Docker (optional)",
      ok: dk.code === 0,
      detail: dk.code === 0 ? "daemon running" : (dk.notFound ? "not installed" : "daemon stopped"),
      ...(dk.code !== 0 ? { fixHint: "Optional: install/start Docker Desktop for container sandboxes" } : {}),
    },
  };
}

export async function runInit(ctx: CliContext, opts: { yes?: boolean } = {}): Promise<number> {
  clack.intro("Oasis — AFK Agent Factory & Mac Control Plane");

  const s = clack.spinner();
  s.start("Checking tools and sandbox drivers...");
  const { checks, sandbox, docker } = await checkInitDeps(ctx.runner);
  s.stop("Dependency check complete");

  for (const r of checks) {
    if (r.status === "ok") clack.log.success(`${r.label}: ${r.detail}`);
    else if (r.status === "warn") clack.log.warn(`${r.label}: ${r.detail}${r.hint ? ` (${r.hint})` : ""}`);
    else clack.log.error(`${r.label}: ${r.detail}${r.hint ? ` (${r.hint})` : ""}`);
  }
  if (sandbox.ok) clack.log.success(`${sandbox.label}: ${sandbox.detail}`);
  else clack.log.warn(`${sandbox.label}: ${sandbox.detail}${sandbox.fixHint ? ` (${sandbox.fixHint})` : ""}`);
  if (docker.ok) clack.log.success(`${docker.label}: ${docker.detail}`);
  else clack.log.info(`${docker.label}: ${docker.detail}`);

  const fixes = fixesFor(checks);
  if (fixes.length > 0) {
    const install = opts.yes
      ? true
      : await clack.confirm({ message: `Install/fix ${fixes.map((f) => f.label).join(", ")} now?`, initialValue: true });
    if (clack.isCancel(install)) {
      clack.cancel("Init cancelled.");
      return 1;
    }
    if (install) {
      for (const fix of fixes) {
        const fs = clack.spinner();
        fs.start(fix.label);
        const res = await ctx.runner.run(fix.cmd, fix.args, { timeoutMs: 10 * 60_000, ...(fix.interactive ? { inherit: true } : {}) });
        if (res.code === 0) fs.stop(`${fix.id}: done`);
        else fs.stop(`${fix.id}: failed (${res.stderr.trim() || `exit ${res.code}`})`);
      }
    }
  }

  const config = existsSync(ctx.paths.configFile) ? readConfig(ctx.paths) : defaultConfig();
  mkdirSync(ctx.paths.logs, { recursive: true });
  mkdirSync(workspacesRoot(ctx.paths, config), { recursive: true });
  writeConfig(ctx.paths, config);

  if (!opts.yes) {
    const fullSetup = await clack.confirm({
      message: "Run full `oasis setup` now (daemon autostart, power policy, agent hosts)?",
      initialValue: false,
    });
    if (!clack.isCancel(fullSetup) && fullSetup) {
      const remaining = SETUP_STEPS.filter((step) => step.id !== "tools" && step.id !== "config");
      const clackCtx: CliContext = { ...ctx, io: clackIo() };
      const run: SetupRun = { results: checks };
      for (const step of remaining) {
        clack.log.step(step.title);
        const ok = await step.run(clackCtx, run);
        if (!ok) {
          clack.cancel("Setup stopped.");
          return 1;
        }
      }
      clack.log.info("Pair your iPhone with: oasis pair. Check any time with: oasis doctor");
    }
  }

  clack.outro("Oasis is ready. Run `oasis` for the TUI, or `oasis factory start <workspace> <repo>`.");
  return 0;
}
