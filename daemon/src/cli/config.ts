// `~/.oasis/config.json`: the owner's machine defaults (host defaults, workspace root, skills repo). Plain JSON.
// Workspaces live in the daemon's store (`wsStore.ts`).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Paths } from "./paths.ts";

export interface Config {
  version: 1;
  /** Parent folder of new workspaces. Default `~/Workspaces`. */
  workspacesRoot?: string;
  hosts: { claude: boolean; agy: boolean };
  /** `--permission-mode` for the Claude host. Default `acceptEdits`. */
  claudePermissionMode?: string;
  /** The skills repo. Default `~/skills`. */
  skillsRepo?: string;
  /** Optional shell command run when a human PR review or comment arrives. Off when unset. */
  reviewHook?: string;
}

export const DEFAULT_PERMISSION_MODE = "acceptEdits";

export const defaultConfig = (): Config => ({ version: 1, hosts: { claude: false, agy: false } });

/** A missing file gives the default; a file that is not valid JSON throws, so no edit overwrites it. */
export function readConfig(paths: Paths): Config {
  let raw: string;
  try {
    raw = readFileSync(paths.configFile, "utf8");
  } catch {
    return defaultConfig();
  }
  let j: Partial<Config>;
  try {
    j = JSON.parse(raw) as Partial<Config>;
  } catch {
    throw new Error(`${paths.configFile} is not valid JSON; fix or remove it`);
  }
  const base = defaultConfig();
  return {
    ...j,
    version: 1,
    hosts: { claude: j.hosts?.claude === true, agy: j.hosts?.agy === true },
  };
}

export function writeConfig(paths: Paths, config: Config): void {
  mkdirSync(dirname(paths.configFile), { recursive: true });
  const tmp = `${paths.configFile}.tmp`;
  writeFileSync(tmp, JSON.stringify(config, null, 2) + "\n");
  renameSync(tmp, paths.configFile);
}

export const workspacesRoot = (paths: Paths, config: Config): string => config.workspacesRoot ?? paths.workspaces;
export const skillsRepoPath = (paths: Paths, config: Config): string => config.skillsRepo ?? paths.skillsRepo;
