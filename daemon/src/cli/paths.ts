// All CLI paths, rooted at a configurable home so tests never touch the real `~`.
//   OASIS_HOME       the Oasis root (default ~/.oasis). The Store's own default dir is OASIS_HOME itself,
//                    but the CLI always passes `<root>/data`, so the database lives in `data/`.
//   OASIS_USER_HOME  stands in for `~` (workspaces, LaunchAgents, ~/.local/bin).
//                    When OASIS_HOME is set and this is not, it is `<OASIS_HOME>/home`, never the real `~`.

import { homedir } from "node:os";
import { join } from "node:path";

export const LAUNCHD_LABEL = "com.oasis.daemon";
export const DEFAULT_PORT = 7878;

export interface Paths {
  userHome: string;
  /** `~/.oasis` */
  root: string;
  /** Store data dir: oasis.db, blobs, attachments */
  data: string;
  logs: string;
  /** `~/Oasis`: workspaces */
  workspaces: string;
  pidFile: string;
  setupFile: string;
  /** Two-slot install: slots/a, slots/b, current symlink, state.json, logs/ */
  app: { dir: string; lock: string; slots: string; current: string; state: string; logs: string };
  launchAgents: string;
  plist: string;
  binDir: string;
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
    workspaces: join(userHome, "Oasis"),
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
