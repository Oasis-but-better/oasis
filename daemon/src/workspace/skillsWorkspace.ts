// Auto-registers the root-level skills repo (~/skills) as its own Oasis workspace so it is
// provisioned as a project for Claude and Antigravity on every machine without manual setup.

import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Repo, Workspace } from "../contract/index.ts";
import { defaultBranch, isRepo, originSlug } from "../github/git.ts";
import type { Store } from "../store/index.ts";

function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function nextWorkspaceId(existing: Workspace[], base = "skills"): string {
  const taken = new Set(existing.map((w) => w.id));
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export async function ensureSkillsWorkspace(
  store: Store,
  skillsDir: string,
): Promise<{ workspace: Workspace; created: boolean } | undefined> {
  if (!existsSync(skillsDir) || !isRepo(skillsDir)) return undefined;
  const target = canonical(skillsDir);
  const existing = store.list<Workspace>("workspaces");
  for (const w of existing) {
    if (canonical(w.folder) === target) return { workspace: w, created: false };
    const repos = store.list<Repo>("repos", w.id);
    if ((repos.length > 0 ? repos : w.repos).some((r) => canonical(r.path) === target)) {
      return { workspace: w, created: false };
    }
  }

  const id = nextWorkspaceId(existing, "skills");
  const slug = (await originSlug(skillsDir)) ?? `local/${basename(skillsDir) || "skills"}`;
  const default_branch = await defaultBranch(skillsDir);
  const repo: Repo = {
    id: slug,
    workspace: id,
    path: skillsDir,
    check: null,
    default_branch,
  };
  const ws: Workspace = {
    id,
    name: "skills",
    folder: skillsDir,
    managed: false,
    repos: [repo],
    archived: false,
  };
  store.upsert("workspaces", ws.id, ws);
  store.upsert("repos", `${ws.id}:${repo.id}`, repo, ws.id);
  return { workspace: ws, created: true };
}
