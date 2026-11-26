// All CLI paths, rooted at a configurable home so tests never touch the real `~`.
//   OASIS_HOME       the Oasis root (default ~/.oasis)
//   OASIS_USER_HOME  stands in for `~` (workspaces, LaunchAgents, ~/.local/bin)
//   OASIS_WORKSPACES optional override for the Workspace Home folder

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LAUNCHD_LABEL = "com.oasis.daemon";
export const DEFAULT_PORT = 7878;

export interface Paths {
  userHome: string;
  root: string;
  data: string;
  logs: string;
  /** Default `~/Workspaces` on fresh installs; keeps `~/Oasis` if already set up there. */
  workspaces: string;
  pidFile: string;
  setupFile: string;
  app: { dir: string; lock: string; slots: string; current: string; state: string; logs: string };
  launchAgents: string;
  plist: string;
  binDir: string;
}

export function resolveWorkspacesDir(userHome: string, root: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.OASIS_WORKSPACES) return env.OASIS_WORKSPACES;
  const modern = join(userHome, "Workspaces");
  const legacy = join(userHome, "Oasis");
  if (!existsSync(modern) && (existsSync(legacy) || existsSync(join(root, "data", "oasis.db")))) return legacy;
  return modern;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const userHome = env.OASIS_USER_HOME ?? (env.OASIS_HOME ? join(env.OASIS_HOME, "home") : homedir());
  const root = env.OASIS_HOME ?? join(userHome, ".oasis");
  const appDir = join(root, "app");
  const launchAgents = join(userHome, "Library", "LaunchAgents");
  return {
    userHome,
    root,
    data: join(root, "data"),
    logs: join(root, "logs"),
    workspaces: resolveWorkspacesDir(userHome, root, env),
    pidFile: join(root, "daemon.pid"),
    setupFile: join(root, "setup.json"),
    app: {
      dir: appDir,
      lock: join(appDir, "update.lock"),
      slots: join(appDir, "slots"),
      current: join(appDir, "current"),
      state: join(appDir, "state.json"),
      logs: join(appDir, "logs"),
    },
    launchAgents,
    plist: join(launchAgents, `${LAUNCHD_LABEL}.plist`),
    binDir: join(userHome, ".local", "bin"),
  };
}
