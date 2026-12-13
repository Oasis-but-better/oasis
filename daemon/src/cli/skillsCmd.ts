// `oasis skills`: the skills linker (daemon/scripts/skills-link.sh, moved from the skills repo's installer).
// The repo is passed in the environment; HOME is the user's home, so tests can point it at a temp dir.

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, skillsRepoPath } from "./config.ts";
import type { CliContext } from "./context.ts";
import { trustSkillsForHosts } from "./hosts.ts";
import { registerSkillsWorkspace } from "./wsStore.ts";

/** `daemon/scripts/skills-link.sh`, from `daemon/{src,dist}/cli/`. */
export const SKILLS_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "skills-link.sh");

const MODES: Record<string, string[]> = { install: [], "--check": ["--check"], "--uninstall": ["--uninstall"] };

export interface SkillsOptions {
  /** `install` (default), `--check` or `--uninstall`. */
  mode?: string;
  repo?: string;
  /** Print the script's output. Default true. */
  quiet?: boolean;
}

/** Run the linker. Returns its exit code; the output goes to `io` unless `quiet`. */
export async function runSkills(ctx: Pick<CliContext, "runner" | "paths" | "env" | "io">, opts: SkillsOptions = {}): Promise<{ code: number; output: string }> {
  const mode = MODES[opts.mode ?? "install"];
  if (!mode) {
    ctx.io.say("usage: oasis skills [install|--check|--uninstall] [--repo <path>]");
    return { code: 2, output: "" };
  }
  const repo = opts.repo ?? skillsRepoPath(ctx.paths, readConfig(ctx.paths));
  const r = await ctx.runner.run("bash", [SKILLS_SCRIPT, ...mode], {
    env: { ...ctx.env, HOME: ctx.paths.userHome, OASIS_SKILLS_REPO: repo },
    timeoutMs: 120_000,
  });
  const output = (r.stdout + r.stderr).trimEnd();
  if (!opts.quiet && output) for (const l of output.split("\n")) ctx.io.say(l);
  if ((opts.mode ?? "install") === "install" && r.code === 0) {
    trustSkillsForHosts(ctx);
    await registerSkillsWorkspace(ctx, repo).catch(() => undefined);
  }
  return { code: r.code, output };
}
