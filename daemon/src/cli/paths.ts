// All CLI paths, rooted at a configurable home so tests never touch the real `~`.
//   OASIS_HOME       the Oasis root (default ~/.oasis)
//   OASIS_USER_HOME  stands in for `~` (workspaces, LaunchAgents, ~/.local/bin)
//   OASIS_WORKSPACES optional override for the Workspace Home folder

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LABEL_PREFIX = "dev.oasis";
/** The daemon the iPhone app connects to. */
export const LAUNCHD_LABEL = "com.oasis.daemon";
export const DEFAULT_PORT = 7878;
export const UPDATE_LABEL = `${LABEL_PREFIX}.update`;
export const POWER_LABEL = `${LABEL_PREFIX}.power`;
/** A workspace's Claude host job. Under a root other than `~/.oasis` (dev, tests, a temp home) the label carries `hostLabels`, so it never collides with the live install's job. */
export const claudeLabel = (paths: Pick<Paths, "hostLabels">, workspace: string): string => `${paths.hostLabels}.claude.${workspace}`;

/** `dev.oasis` for the default root; `dev.oasis.<8 hex of the root>` for any other. */
export function hostLabelPrefix(root: string, userHome: string): string {
  return root === join(userHome, ".oasis") ? LABEL_PREFIX : `${LABEL_PREFIX}.${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;
}

export interface Paths {
  userHome: string;
  /** Prefix of the Claude host job labels (`claudeLabel`). */
  hostLabels: string;
  root: string;
  data: string;
  logs: string;
  pidFile: string;
  /** The daemon's LaunchAgent. */
  plist: string;
  configFile: string;
  powerFile: string;
  /** The root-owned script the power LaunchDaemon runs. */
  powerTick: string;
  /** The root tick's log (root's, not the user's folder). */
  powerLog: string;
  /** Default parent of new workspaces. `config.workspacesRoot` overrides it. */
  workspaces: string;
  skillsRepo: string;
  app: { dir: string; lock: string; slots: string; current: string; state: string; logs: string };
  launchAgents: string;
  launchDaemons: string;
  binDir: string;
  claudeJson: string;
  claudeSettings: string;
  agySettings: string;
  trash: string;
}

/** Default `~/Workspaces`; keeps `~/Oasis` where an older install already uses it. `OASIS_WORKSPACES` overrides. */
export function resolveWorkspacesDir(userHome: string, root: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.OASIS_WORKSPACES) return env.OASIS_WORKSPACES;
  const modern = join(userHome, "Workspaces");
  const legacy = join(userHome, "Oasis");
  if (!existsSync(modern) && (existsSync(legacy) || existsSync(join(root, "data", "oasis.db")))) return legacy;
  return modern;
}

export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  // Under sudo (`sudo oasis power install`) the home is the invoking user's, not root's.
  const sudoHome = env.SUDO_USER && !env.OASIS_HOME ? join("/Users", env.SUDO_USER) : undefined;
  const userHome = env.OASIS_USER_HOME ?? (env.OASIS_HOME ? join(env.OASIS_HOME, "home") : (sudoHome ?? homedir()));
  const root = env.OASIS_HOME ?? join(userHome, ".oasis");
  const appDir = join(root, "app");
  return {
    userHome,
    hostLabels: hostLabelPrefix(root, sudoHome ?? homedir()),
    root,
    data: join(root, "data"),
    logs: join(root, "logs"),
    pidFile: join(root, "daemon.pid"),
    plist: join(userHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
    configFile: join(root, "config.json"),
    powerFile: join(root, "power.json"),
    powerTick: env.OASIS_HOME ? join(env.OASIS_HOME, "libexec", "oasis-power-tick") : "/usr/local/libexec/oasis-power-tick",
    powerLog: env.OASIS_HOME ? join(env.OASIS_HOME, "var-log", "oasis-power.log") : "/var/log/oasis-power.log",
    workspaces: resolveWorkspacesDir(userHome, root, env),
    skillsRepo: join(userHome, "skills"),
    app: {
      dir: appDir,
      lock: join(appDir, "update.lock"),
      slots: join(appDir, "slots"),
      current: join(appDir, "current"),
      state: join(appDir, "state.json"),
      logs: join(appDir, "logs"),
    },
    launchAgents: join(userHome, "Library", "LaunchAgents"),
    launchDaemons: env.OASIS_HOME ? join(env.OASIS_HOME, "LaunchDaemons") : "/Library/LaunchDaemons",
    binDir: join(userHome, ".local", "bin"),
    claudeJson: join(userHome, ".claude.json"),
    claudeSettings: join(userHome, ".claude", "settings.json"),
    agySettings: join(userHome, ".gemini", "antigravity-cli", "settings.json"),
    trash: join(userHome, ".Trash"),
  };
}
