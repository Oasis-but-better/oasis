// Disk and git side of workspaces. No store access: handlers decide what to write.

import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import type { Repo } from "../contract/index.ts";
import type { GitHub } from "../github/gh.ts";
import { seedEnvFromTemplates } from "./env.ts";
import { checkUnpushedWork, defaultBranch, git, hasRemote, hasUnpushedWork, isRepo, originSlug, remoteSlug, type UnpushedWork } from "../github/git.ts";

/** A segment starts with a letter, digit or underscore: no `.`, `..`, leading `-` or `.`. */
const SEG = "[A-Za-z0-9_][A-Za-z0-9_.-]*";
export const SLUG_RE = new RegExp(`^${SEG}/${SEG}$`);
export const NAME_RE = new RegExp(`^${SEG}$`);

export function defaultRoot(userHome: string = homedir(), dataRoot: string = join(userHome, ".oasis")): string {
  const modern = join(userHome, "Workspaces");
  const legacy = join(userHome, "Oasis");
  if (!existsSync(modern) && (existsSync(legacy) || existsSync(join(dataRoot, "data", "oasis.db")))) return legacy;
  return modern;
}

export function slugify(name: string): string {
  const s = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!s) throw new Error(`workspace name has no usable characters: "${name}"`);
  return s;
}

export function expandPath(input: string, userHome: string = homedir()): string {
  const t = input.trim();
  if (t === "~") return resolve(userHome);
  if (t.startsWith("~/")) return resolve(join(userHome, t.slice(2)));
  return resolve(t);
}

/** Move a folder into the Trash under a unique name (`<name>`, else `<name>-<time>`). Returns where it went. */
export function moveToTrash(path: string, trash: string, now: number = Date.now()): string {
  mkdirSync(trash, { recursive: true });
  let dest = join(trash, basename(path));
  if (existsSync(dest)) dest = `${dest}-${now}`;
  try {
    renameSync(path, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    cpSync(path, dest, { recursive: true, verbatimSymlinks: true });
    rmSync(path, { recursive: true, force: true });
  }
  return dest;
}

export class WorkspaceManager {
  readonly root: string;
  readonly userHome: string;

  constructor(
    private readonly gh: GitHub,
    root: string = defaultRoot(),
    userHome: string = homedir(),
  ) {
    this.root = resolve(root);
    this.userHome = resolve(userHome);
  }

  folderFor(id: string): string {
    return join(this.root, id);
  }

  /** A folder source may not sit at or inside the Workspace Home: those folders are Oasis's own. */
  assertOutsideRoot(path: string): void {
    const p = expandPath(path, this.userHome);
    if (p === this.root || p.startsWith(this.root + sep)) throw new Error(`folder is inside the workspace root: ${p}`);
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

  /** The user's Trash. */
  get trash(): string {
    return join(this.userHome, ".Trash");
  }

  /** A workspace folder goes to the Trash, not to oblivion. A missing path is fine. */
  trashDir(path: string): string | undefined {
    return existsSync(path) ? moveToTrash(path, this.trash) : undefined;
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
      // After a fork, origin is the fork and `upstream` is the repo asked for.
      if (isRepo(dest) && ((await originSlug(dest)) === slug || (await remoteSlug(dest, "upstream")) === slug)) return this.describe(workspace, dest, slug);
      throw new Error(`${dest} already exists`);
    }
    await this.gh.cloneRepo(slug, name, folder);
    await seedEnvFromTemplates(dest).catch(() => undefined);
    return this.describe(workspace, dest, slug);
  }

  /** `gh repo create`, private by default unless `isPrivate === false`. */
  async createRepo(workspace: string, folder: string, repo: string, isPrivate = true): Promise<Repo> {
    const name = repo.split("/").pop() as string;
    if (!NAME_RE.test(name) || (repo.includes("/") && !SLUG_RE.test(repo))) throw new Error(`bad repo name: ${repo}`);
    await this.gh.createRepo(repo, folder, { private: isPrivate });
    return this.describe(workspace, join(folder, name), repo.includes("/") ? repo : undefined);
  }

  /** Initialize git if needed, attach an existing or newly created GitHub repo as `origin`, and push. */
  async attachGithub(
    workspace: string,
    wsFolder: string,
    subpath: string | undefined,
    repo: string,
    opts: { private?: boolean; create?: boolean } = {},
  ): Promise<Repo> {
    const name = repo.split("/").pop() as string;
    if (!NAME_RE.test(name) || (repo.includes("/") && !SLUG_RE.test(repo))) throw new Error(`bad repo name: ${repo}`);
    const base = realpathSync(wsFolder);
    const dir = subpath ? realpathSync(join(base, subpath)) : base;
    if (dir !== base && !dir.startsWith(base + sep)) throw new Error(`path is outside workspace: ${subpath}`);
    if (await hasRemote(dir).catch(() => false)) {
      const existing = await originSlug(dir);
      if (existing) throw new Error(`folder already has origin remote: ${existing}`);
    }
    if (!isRepo(dir)) {
      try {
        await git(dir, "init", "-b", "main");
      } catch {
        await git(dir, "init");
      }
    }
    const hasCommit = await git(dir, "rev-parse", "--verify", "HEAD").then(() => true, () => false);
    if (!hasCommit) {
      await git(dir, "add", "-A");
      const staged = await git(dir, "status", "--porcelain");
      await git(dir, "commit", ...(staged ? [] : ["--allow-empty"]), "-m", "Initial commit");
    }
    if (opts.create !== false) {
      await this.gh.createRepoFromSource(repo, dir, { private: opts.private ?? true });
    } else {
      const slug = repo.includes("/") ? repo : repo;
      const branch = await git(dir, "rev-parse", "--abbrev-ref", "HEAD");
      await git(dir, "remote", "add", "origin", `https://github.com/${slug}.git`);
      await git(dir, "push", "-u", "origin", branch || "main");
    }
    return this.describe(workspace, dir, repo.includes("/") ? repo : undefined);
  }

  /** An existing folder: itself a repo, or holding repos one level down, or empty of repos (no remote). */
  async inspectFolder(workspace: string, folder: string): Promise<Repo[]> {
    const dir = expandPath(folder, this.userHome);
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
