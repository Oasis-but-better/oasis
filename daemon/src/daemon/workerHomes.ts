// Per-account CLI config folders: CLAUDE_CONFIG_DIR / CODEX_HOME (for checking secondary CLI sign-ins).

import { homedir } from "node:os";
import { join } from "node:path";
import type { Settings, WorkerProvider } from "../contract/index.ts";

/** The variable that points each CLI at its config folder. */
export const HOME_ENV: Partial<Record<WorkerProvider, string>> = {
  "claude-code": "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
};

/** `~/x` → `<home>/x`; other paths as they are. */
export function expandHome(dir: string, userHome: string = homedir()): string {
  return dir === "~" ? userHome : dir.startsWith("~/") ? join(userHome, dir.slice(2)) : dir;
}

/** The provider's config folder from settings, expanded. Undefined = the CLI's own default. */
export function workerHome(settings: Partial<Settings> | undefined, provider: WorkerProvider, userHome?: string): string | undefined {
  const dir = settings?.worker_homes?.[provider];
  return dir && HOME_ENV[provider] ? expandHome(dir, userHome) : undefined;
}

/** Environment for probing this provider: its config folder variable, when set. */
export function workerHomeEnv(settings: Partial<Settings> | undefined, provider: WorkerProvider, userHome?: string): Record<string, string> {
  const dir = workerHome(settings, provider, userHome);
  const name = HOME_ENV[provider];
  return dir && name ? { [name]: dir } : {};
}
