// Install & sign-in actions offered by the Oasis setup wizard (`Setup.tsx`).
// Pure action descriptors + runner helpers so tests can verify them without touching the real machine.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult } from "./checks.ts";
import type { CliContext } from "./context.ts";
import type { Runner } from "./runner.ts";
import { missingSkills } from "../skills/skills.ts";

export interface SetupAction {
  id: string;
  label: string;
  cmd: string;
  args: string[];
  /** True when the command needs direct terminal stdin/stdout (e.g. OAuth / login flows). */
  interactive: boolean;
  /** Optional shell command string for multi-step scripts (runs via `sh -c`). */
  shell?: string;
}

const byId = (results: readonly CheckResult[], id: string) => results.find((r) => r.id === id);

/** Actions to fix core feature prerequisites (`gh`, `tailscale`). */
export function coreActions(results: readonly CheckResult[]): SetupAction[] {
  const out: SetupAction[] = [];
  const gh = byId(results, "gh");
  if (gh?.status === "missing") {
    out.push({ id: "install-gh", label: "Install GitHub CLI (brew install gh)", cmd: "brew", args: ["install", "gh"], interactive: false });
  } else if (gh?.status === "warn") {
    out.push({ id: "login-gh", label: "Sign in to GitHub (gh auth login)", cmd: "gh", args: ["auth", "login"], interactive: true });
  }
  const ts = byId(results, "tailscale");
  if (ts?.status === "missing") {
    out.push({ id: "install-tailscale", label: "Install Tailscale (brew install --cask tailscale)", cmd: "brew", args: ["install", "--cask", "tailscale"], interactive: false });
  } else if (ts?.status === "warn") {
    out.push({ id: "open-tailscale", label: "Open Tailscale app to sign in", cmd: "open", args: ["-a", "Tailscale"], interactive: false });
  }
  return out;
}

/** Optional AI CLI + skills repo actions (completely skippable). */
export function optionalCliActions(results: readonly CheckResult[], userHome: string, skillsDir?: string): SetupAction[] {
  const out: SetupAction[] = [];
  const claude = byId(results, "claude");
  if (claude?.status === "missing") {
    out.push({ id: "install-claude", label: "Install Claude Code (npm i -g @anthropic-ai/claude-code)", cmd: "npm", args: ["install", "-g", "@anthropic-ai/claude-code"], interactive: false });
  } else if (claude?.status === "warn" && !claude.appOnly) {
    out.push({ id: "login-claude", label: "Sign in to Claude Code (claude auth login)", cmd: claude.bin ?? "claude", args: ["auth", "login"], interactive: true });
  }

  const agy = byId(results, "agy");
  if (agy?.status === "missing") {
    out.push({ id: "open-agy-web", label: "Open antigravity.google to download the Antigravity app", cmd: "open", args: ["https://antigravity.google"], interactive: false });
  } else if (agy?.status === "warn" && !agy.appOnly) {
    out.push({ id: "login-agy", label: "Sign in to Antigravity (agy)", cmd: "agy", args: [], interactive: true });
  }

  const codex = byId(results, "codex");
  if (codex?.status === "missing") {
    out.push({ id: "install-codex", label: "Install Codex (npm i -g @openai/codex)", cmd: "npm", args: ["install", "-g", "@openai/codex"], interactive: false });
  } else if (codex?.status === "warn" && !codex.appOnly) {
    out.push({ id: "login-codex", label: "Sign in to Codex (codex login)", cmd: codex.bin ?? "codex", args: ["login"], interactive: true });
  }

  const skillsRepoDir = join(userHome, "skills");
  if (missingSkills(skillsDir).length > 0) {
    const script = existsSync(join(skillsRepoDir, "install.sh"))
      ? `git -C "${skillsRepoDir}" pull --ff-only && "${skillsRepoDir}/install.sh"`
      : `git clone https://github.com/Oasis-but-better/skills.git "${skillsRepoDir}" && "${skillsRepoDir}/install.sh"`;
    out.push({ id: "install-skills", label: "Install skills (~/.agents/skills)", cmd: "sh", args: ["-c", script], interactive: false, shell: script });
  } else if (existsSync(join(skillsRepoDir, "install.sh"))) {
    const script = `git -C "${skillsRepoDir}" pull --ff-only && "${skillsRepoDir}/install.sh"`;
    out.push({ id: "update-skills", label: "Update skills", cmd: "sh", args: ["-c", script], interactive: false, shell: script });
  }
  return out;
}

export async function runSetupAction(
  ctx: CliContext,
  action: SetupAction,
  runInteractive: (cmd: string, args: string[]) => Promise<{ ok: boolean; message: string }>,
): Promise<{ ok: boolean; message: string }> {
  if (action.interactive) return runInteractive(action.cmd, action.args);
  const r = await (ctx.runner as Runner).run(action.cmd, action.args, { timeoutMs: 180_000 });
  if (r.notFound) return { ok: false, message: `${action.cmd} is not installed on PATH` };
  if (r.code === 0) return { ok: true, message: `${action.label.split(" (")[0]} succeeded` };
  const detail = (r.stderr.trim() || r.stdout.trim()).split("\n").slice(-2).join(" | ");
  return { ok: false, message: detail || `${action.cmd} exited ${r.code}` };
}
