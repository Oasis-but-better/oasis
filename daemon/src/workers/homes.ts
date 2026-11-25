// Per-account worker instances (daemon/workers.md, "Accounts"): each worker CLI can run with its own config folder,
// so Claude Code and Codex can be signed in to another account than the user's own CLI. Setting `worker_homes`.

import { homedir } from "node:os";
import { join } from "node:path";
import type { Settings, WorkerProvider } from "../contract/index.ts";

/** The variable that points each CLI at its config folder. A provider absent here has no such setting. */
export const HOME_ENV: Partial<Record<WorkerProvider, string>> = { "claude-code": "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME" };

/** `~/x` → `<home>/x`; other paths as they are. */
export function expandHome(dir: string, userHome: string = homedir()): string {
  return dir === "~" ? userHome : dir.startsWith("~/") ? join(userHome, dir.slice(2)) : dir;
}

/** The provider's config folder from settings, expanded. Undefined = the CLI's own default. */
export function workerHome(settings: Partial<Settings> | undefined, provider: WorkerProvider, userHome?: string): string | undefined {
  const dir = settings?.worker_homes?.[provider];
  return dir && HOME_ENV[provider] ? expandHome(dir, userHome) : undefined;
}

/** Environment for a worker run (or a status probe) of this provider: its config folder variable, when set. */
export function workerHomeEnv(settings: Partial<Settings> | undefined, provider: WorkerProvider, userHome?: string): Record<string, string> {
  const dir = workerHome(settings, provider, userHome);
  const name = HOME_ENV[provider];
  return dir && name ? { [name]: dir } : {};
}

/** Codex's folder: `CODEX_HOME` from settings, else `~/.codex`. */
export function codexHome(settings: Partial<Settings> | undefined, userHome: string = homedir()): string {
  return workerHome(settings, "codex", userHome) ?? join(userHome, ".codex");
}
