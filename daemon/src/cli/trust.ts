// Mark workspace folders trusted for the agents' own remote-control hosts.
// Both edits are read-modify-write: a backup first, other keys kept, an unreadable file left alone.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const BACKUP_SUFFIX = ".oasis-backup";

type Json = Record<string, unknown>;

function readJson(file: string): Json {
  if (!existsSync(file)) return {};
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON; not editing it`);
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) throw new Error(`${file} is not a JSON object; not editing it`);
  return j as Json;
}

function writeJson(file: string, j: Json, before: string | null): void {
  mkdirSync(dirname(file), { recursive: true });
  // Keep the original mode (`~/.claude.json` is 0600); a new file gets the default.
  const mode = existsSync(file) ? statSync(file).mode & 0o777 : 0o644;
  const put = (path: string, text: string) => {
    writeFileSync(path, text, { mode });
    chmodSync(path, mode); // writeFileSync's mode is masked by umask and ignored on an existing file
  };
  if (before !== null) put(`${file}${BACKUP_SUFFIX}`, before);
  const tmp = `${file}.oasis-tmp`;
  put(tmp, JSON.stringify(j, null, 2) + "\n");
  renameSync(tmp, file);
}

const slurp = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);

/** `~/.claude.json`: `projects[<path>].hasTrustDialogAccepted = true`. Returns true when the file changed. */
export function trustClaudeWorkspace(claudeJson: string, folder: string): boolean {
  const j = readJson(claudeJson);
  const projects = (typeof j.projects === "object" && j.projects !== null ? j.projects : {}) as Record<string, Json>;
  const entry = projects[folder] ?? {};
  if (entry.hasTrustDialogAccepted === true) return false;
  const before = slurp(claudeJson);
  j.projects = { ...projects, [folder]: { ...entry, hasTrustDialogAccepted: true } };
  writeJson(claudeJson, j, before);
  return true;
}

/** `~/.gemini/antigravity-cli/settings.json`: add the folder to `trustedWorkspaces`. Returns true when the file changed. */
export function trustAgyWorkspace(settingsFile: string, folder: string): boolean {
  const j = readJson(settingsFile);
  const list = Array.isArray(j.trustedWorkspaces) ? (j.trustedWorkspaces as unknown[]) : [];
  if (list.includes(folder)) return false;
  const before = slurp(settingsFile);
  j.trustedWorkspaces = [...list, folder];
  writeJson(settingsFile, j, before);
  return true;
}

/**
 * `~/.claude/settings.json`: add `dir` to `permissions.additionalDirectories` and allow Read/Edit/Write
 * inside `dir` (plus `Bash(oasis skills*)`) so any Claude session can work with `~/skills`.
 */
export function allowClaudeAdditionalDir(settingsFile: string, dir: string): boolean {
  const j = readJson(settingsFile);
  const perms = (typeof j.permissions === "object" && j.permissions !== null && !Array.isArray(j.permissions) ? j.permissions : {}) as Json;
  const addDirs = Array.isArray(perms.additionalDirectories) ? [...(perms.additionalDirectories as unknown[])] : [];
  const allow = Array.isArray(perms.allow) ? [...(perms.allow as unknown[])] : [];

  let changed = false;
  if (!addDirs.includes(dir)) {
    addDirs.push(dir);
    changed = true;
  }
  for (const rule of [`Read(${dir}/**)`, `Edit(${dir}/**)`, `Write(${dir}/**)`, "Bash(oasis skills*)"]) {
    if (!allow.includes(rule)) {
      allow.push(rule);
      changed = true;
    }
  }
  if (!changed) return false;
  const before = slurp(settingsFile);
  j.permissions = { ...perms, additionalDirectories: addDirs, allow };
  writeJson(settingsFile, j, before);
  return true;
}

