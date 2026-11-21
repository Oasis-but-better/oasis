// Disk and git side of workspaces. No store access: handlers decide what to write.

import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { Repo } from "../contract/index.ts";
import type { GitHub } from "../github/gh.ts";
import { checkUnpushedWork, defaultBranch, hasUnpushedWork, isRepo, originSlug, type UnpushedWork } from "../github/git.ts";

/** A segment starts with a letter, digit or underscore: no `.`, `..`, leading `-` or `.`. */
const SEG = "[A-Za-z0-9_][A-Za-z0-9_.-]*";
export const SLUG_RE = new RegExp(`^${SEG}/${SEG}$`);
const NAME_RE = new RegExp(`^${SEG}$`);

export function defaultRoot(): string {
  return join(homedir(), "Oasis");
}

export function slugify(name: string): string {
  const s = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) throw new Error(`workspace name has no usable characters: "${name}"`);
  return s;
}

export class WorkspaceManager {
  readonly root: string;

  constructor(
    private readonly gh: GitHub,
    root: string = defaultRoot(),
  ) {
    this.root = resolve(root);
  }

  folderFor(id: string): string {
    return join(this.root, id);
  }

  /** A folder source may not sit at or inside the Oasis root: those folders are Oasis's own. */
  assertOutsideRoot(path: string): void {
    const p = resolve(path);
    if (p === this.root || p.startsWith(this.root + sep)) throw new Error(`folder is inside the Oasis root: ${p}`);
  }

  /** Create an empty managed folder; fails when it already exists. */
  makeFolder(id: string): string {
    const folder = this.folderFor(id);
    if (existsSync(folder)) throw new Error(`folder already exists: ${folder}`);
    mkdirSync(folder, { recursive: true });
    return folder;
  }

  /** Idempotent: a missing path is fine. Callers pass only paths of managed workspaces. */
  removeDir(path: string): void {
    rmSync(path, { recursive: true, force: true });
  }

  private async describe(workspace: string, dir: string, slug?: string): Promise<Repo> {
    return {
      id: (await originSlug(dir)) ?? slug ?? `local/${basename(dir)}`,
      workspace,
      path: dir,
      check: null,
      default_branch: await defaultBranch(dir),
    };
  }

  async cloneRepo(workspace: string, folder: string, slug: string): Promise<Repo> {
    if (!SLUG_RE.test(slug)) throw new Error(`repo must be "owner/name": ${slug}`);
    const name = slug.split("/")[1] as string;
    const dest = join(folder, name);
    if (existsSync(dest)) {
      // Re-adding a repo whose checkout stayed on disk: reuse it when it is the same repo.
      if (isRepo(dest) && (await originSlug(dest)) === slug) return this.describe(workspace, dest, slug);
      throw new Error(`${dest} already exists`);
    }
    await this.gh.cloneRepo(slug, name, folder);
    return this.describe(workspace, dest, slug);
  }

  /** `gh repo create`, private by default. `repo` is "name" or "owner/name". */
  async createRepo(workspace: string, folder: string, repo: string): Promise<Repo> {
    const name = repo.split("/").pop() as string;
    if (!NAME_RE.test(name) || (repo.includes("/") && !SLUG_RE.test(repo))) throw new Error(`bad repo name: ${repo}`);
    await this.gh.createRepo(repo, folder);
    return this.describe(workspace, join(folder, name), repo.includes("/") ? repo : undefined);
  }

  /** An existing folder: itself a repo, or holding repos one level down, or empty of repos (no remote). */
  async inspectFolder(workspace: string, folder: string): Promise<Repo[]> {
    const dir = resolve(folder);
    if (!existsSync(dir)) throw new Error(`folder not found: ${dir}`);
    if (isRepo(dir)) return [await this.describe(workspace, dir)];
    const repos: Repo[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const sub = join(dir, e.name);
      if (e.isDirectory() && !e.name.startsWith(".") && isRepo(sub)) repos.push(await this.describe(workspace, sub));
    }
    return repos;
  }

  async checkWork(repos: Repo[]): Promise<UnpushedWork[]> {
    const out: UnpushedWork[] = [];
    for (const r of repos) out.push(await checkUnpushedWork(r.path, r.id));
    return out.filter(hasUnpushedWork);
  }
}
