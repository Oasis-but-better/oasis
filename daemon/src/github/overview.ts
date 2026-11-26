// The Repos tab's reads: `repo.overview`, `repo.prs`, `pr.view`. Read-only: gh for GitHub, git in the repo's checkout
// for status, branches and commits. Nothing here writes to GitHub or to the checkout, and nothing fetches.
// Results are cached for CACHE_MS; `fresh` (or a `refresh` of kind `repos`) skips the cache.

import type { GhPrDetail, GhPrRow, GraphCommit, PullRequest, RepoCommitDetail, RepoGraphPage, Repo, RepoBranch, RepoCommit, RepoOverview, RepoPrPage, RepoStatus, Workspace } from "../contract/index.ts";
import type { Clock } from "../core/interfaces.ts";
import type { Store } from "../store/index.ts";
import { type GitHub, parseDiff } from "./gh.ts";
import { git as realGit, gitEnv, hasRemote } from "./git.ts";

/** `git` output untrimmed (a patch keeps its shape). */
const gitEnvRaw = (cwd: string, ...args: string[]) => gitEnv(cwd, {}, ...args);

export const CACHE_MS = 30_000;
export const OVERVIEW_PRS = 5;
export const PAGE_SIZE = 20;
const BRANCH_LIMIT = 40;
const COMMIT_LIMIT = 10;
const LINK_SCAN = 100;
/** Commits per `repo.graph` page. */
export const GRAPH_PAGE = 150;
const COMMIT_FILES_MAX = 300;
const DIFF_LINES_MAX = 1500;
const GRAPH_FORMAT = "%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s";

export type GitFn = (cwd: string, ...args: string[]) => Promise<string>;

/** `git status --porcelain=v2 --branch`: branch, upstream, ahead/behind and the changed-file counts. */
export function parseStatus(text: string): RepoStatus {
  const s: RepoStatus = { branch: "HEAD", ahead: 0, behind: 0, clean: true, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  for (const line of text.split("\n")) {
    if (line.startsWith("# branch.head ")) s.branch = line.slice(14).trim() === "(detached)" ? "HEAD" : line.slice(14).trim();
    else if (line.startsWith("# branch.upstream ")) s.upstream = line.slice(18).trim();
    else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(line);
      if (m) { s.ahead = Number(m[1]); s.behind = Number(m[2]); }
    } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
      const xy = line.split(" ")[1] ?? "..";
      if (xy[0] !== ".") s.staged++;
      if (xy[1] !== ".") s.unstaged++;
    } else if (line.startsWith("u ")) s.conflicted++;
    else if (line.startsWith("? ")) s.untracked++;
  }
  s.clean = s.staged + s.unstaged + s.untracked + s.conflicted === 0;
  return s;
}

interface RefRow { name: string; remote: boolean; sha: string; date: string; subject: string }

export function parseRefs(text: string): RefRow[] {
  const rows: RefRow[] = [];
  for (const line of text.split("\n")) {
    const [ref, sha, date, ...subject] = line.split("\x1f");
    if (!ref || !sha) continue;
    if (ref.startsWith("refs/remotes/")) {
      const name = ref.slice("refs/remotes/".length).replace(/^[^/]+\//, "");
      if (name === "HEAD" || ref.endsWith("/HEAD")) continue;
      rows.push({ name, remote: true, sha, date: date ?? "", subject: subject.join("\x1f") });
    } else if (ref.startsWith("refs/heads/")) {
      rows.push({ name: ref.slice("refs/heads/".length), remote: false, sha, date: date ?? "", subject: subject.join("\x1f") });
    }
  }
  return rows;
}

export function parseCommits(text: string): RepoCommit[] {
  return text.split("\n").filter(Boolean).map((l) => {
    const [sha, author, date, ...subject] = l.split("\x1f");
    return { sha: (sha ?? "").slice(0, 7), author: author ?? "", date: date ?? "", subject: subject.join("\x1f") };
  });
}

/** `git log --format=GRAPH_FORMAT` lines. */
export function parseGraph(text: string): GraphCommit[] {
  return text.split("\n").filter(Boolean).map((l) => {
    const [sha, parents, author, date, refs, ...subject] = l.split("\x1f");
    return {
      sha: sha ?? "", parents: (parents ?? "").split(" ").filter(Boolean), author: author ?? "", date: date ?? "",
      refs: (refs ?? "").split(", ").map((r) => r.trim()).filter((r) => r && r !== "origin/HEAD"), subject: subject.join("\x1f"),
    };
  });
}

interface Entry<T> { at: number; value: T }

export class RepoReader {
  private cache = new Map<string, Entry<unknown>>();

  constructor(private readonly deps: { store: Store; gh: GitHub; clock: Clock; git?: GitFn }) {}

  private get git(): GitFn { return this.deps.git ?? realGit; }

  /** Drops every cached read: the next one goes to gh and git. */
  clear(): void { this.cache.clear(); }

  private async cached<T>(key: string, fresh: boolean | undefined, make: () => Promise<T>): Promise<T> {
    const now = this.deps.clock.now().getTime();
    const hit = this.cache.get(key) as Entry<T> | undefined;
    if (!fresh && hit && now - hit.at < CACHE_MS) return hit.value;
    const value = await make();
    this.cache.set(key, { at: now, value });
    return value;
  }

  private find(workspace: string, repoId: string): Repo {
    const ws = this.deps.store.get<Workspace>("workspaces", workspace);
    if (!ws) throw new Error(`unknown workspace: ${workspace}`);
    const repo = ws.repos.find((r) => r.id === repoId);
    if (!repo) throw new Error(`unknown repo ${repoId} in workspace ${workspace}`);
    return repo;
  }

  private readAt(): string { return this.deps.clock.now().toISOString(); }

  /** Oasis PRs of the workspace, to mark the GitHub rows an Oasis task opened. */
  private oasisLinks(workspace: string, repoId: string): (number: number, branch: string) => { oasis_pr?: number; oasis_task?: number } {
    const mine = this.deps.store.list<PullRequest>("prs", workspace).filter((p) => (p.repo ?? repoId) === repoId);
    return (number, branch) => {
      const p = mine.find((x) => x.number === number) ?? mine.find((x) => x.branch === branch && x.state === "open") ?? mine.find((x) => x.branch === branch);
      return p ? { oasis_pr: p.id, oasis_task: p.task } : {};
    };
  }

  /** Every branch's history in topological order, a page at a time (`cursor` = commits to skip). */
  async graph(a: { workspace: string; repo: string; cursor?: string; fresh?: boolean }): Promise<RepoGraphPage> {
    const repo = this.find(a.workspace, a.repo);
    const skip = Math.max(0, Number(a.cursor ?? "0") || 0);
    return this.cached(`g|${a.workspace}|${a.repo}|${skip}`, a.fresh, async () => {
      const out = await this.git(repo.path, "log", "--branches", "--remotes", "--tags", "HEAD", "--topo-order", `--format=${GRAPH_FORMAT}`, `--skip=${skip}`, "-n", String(GRAPH_PAGE + 1)).catch(() => "");
      const all = parseGraph(out);
      const head = await this.git(repo.path, "symbolic-ref", "--short", "-q", "HEAD").catch(() => "");
      return {
        workspace: a.workspace, repo: a.repo, commits: all.slice(0, GRAPH_PAGE), ...(head ? { head } : {}),
        ...(all.length > GRAPH_PAGE ? { next_cursor: String(skip + GRAPH_PAGE) } : {}), read_at: this.readAt(),
      };
    });
  }

  /** One commit: full message and the files it changed against its first parent. */
  async commit(a: { workspace: string; repo: string; sha: string }): Promise<RepoCommitDetail> {
    const repo = this.find(a.workspace, a.repo);
    if (!/^[0-9a-f]{4,40}$/i.test(a.sha)) throw new Error(`not a commit sha: ${a.sha}`);
    return this.cached(`c|${a.workspace}|${a.repo}|${a.sha}`, false, async () => {
      const head = await this.git(repo.path, "show", "-s", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%B", a.sha);
      const [sha, parents, author, email, date, refs, ...msg] = head.split("\x1f");
      const patch = await gitEnvRaw(repo.path, "show", "--format=", "--patch", "--no-color", "--find-renames", "--first-parent", a.sha).catch(() => "");
      const files = parseDiff(patch).slice(0, COMMIT_FILES_MAX).map((f) => (f.diff && f.diff.length > DIFF_LINES_MAX ? { ...f, diff: f.diff.slice(0, DIFF_LINES_MAX) } : f));
      return {
        workspace: a.workspace, repo: a.repo, sha: sha ?? a.sha, parents: (parents ?? "").split(" ").filter(Boolean), author: author ?? "", email: email ?? "",
        date: date ?? "", refs: (refs ?? "").split(", ").map((r) => r.trim()).filter(Boolean), message: msg.join("\x1f").trim(), files,
      };
    });
  }

  async overview(a: { workspace: string; repo: string; fresh?: boolean }): Promise<RepoOverview> {
    const repo = this.find(a.workspace, a.repo);
    return this.cached(`o|${a.workspace}|${a.repo}`, a.fresh, () => this.buildOverview(a.workspace, repo));
  }

  private async buildOverview(workspace: string, repo: Repo): Promise<RepoOverview> {
    const { gh } = this.deps;
    const git = this.git;
    const dir = repo.path;
    const link = this.oasisLinks(workspace, repo.id);
    const remote = await hasRemote(dir).catch(() => false);
    const status = parseStatus(await git(dir, "status", "--porcelain=v2", "--branch"));

    // GitHub: open PRs (newest 5 shown, up to 100 scanned to link branches) and the three totals. A failure leaves the git parts intact.
    let prs: GhPrRow[] = [];
    let openAll: GhPrRow[] = [];
    let counts: RepoOverview["counts"];
    let github_error: string | undefined;
    if (remote) {
      try {
        const [list, c] = await Promise.all([gh.listPrRows(repo.id, "open", LINK_SCAN), gh.prCounts(repo.id)]);
        openAll = list.map((r) => ({ ...r, ...link(r.number, r.branch) }));
        prs = openAll.slice(0, OVERVIEW_PRS);
        counts = c;
      } catch (e) {
        github_error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      }
    }

    const hasRef = async (ref: string) => git(dir, "rev-parse", "--verify", "--quiet", ref).then(() => true, () => false);
    const defaultRef = (await hasRef(`refs/remotes/origin/${repo.default_branch}`)) ? `origin/${repo.default_branch}` : repo.default_branch;
    const localDefault = await hasRef(`refs/heads/${repo.default_branch}`);
    const default_behind = localDefault && defaultRef !== repo.default_branch
      ? Number(await git(dir, "rev-list", "--count", `${repo.default_branch}..${defaultRef}`).catch(() => "0")) || 0 : 0;

    const refs = parseRefs(await git(dir, "for-each-ref", "--sort=-committerdate", "--format=%(refname)%1f%(objectname:short)%1f%(committerdate:iso-strict)%1f%(subject)", "refs/heads", "refs/remotes").catch(() => ""));
    const byName = new Map<string, { local?: RefRow; remote?: RefRow }>();
    for (const r of refs) {
      const e = byName.get(r.name) ?? {};
      if (r.remote) e.remote = r; else e.local = r;
      byName.set(r.name, e);
    }
    const names = [...byName.keys()].sort((x, y) => {
      if (x === repo.default_branch) return -1;
      if (y === repo.default_branch) return 1;
      const d = (n: string) => Date.parse((byName.get(n)?.local ?? byName.get(n)?.remote)?.date ?? "") || 0;
      return d(y) - d(x);
    }).slice(0, BRANCH_LIMIT);
    const branches: RepoBranch[] = await Promise.all(names.map(async (name) => {
      const e = byName.get(name) as { local?: RefRow; remote?: RefRow };
      const tip = e.local ?? (e.remote as RefRow);
      let ahead = 0;
      let behind = 0;
      if (name !== repo.default_branch) {
        const ref = e.local ? name : `origin/${name}`;
        const out = await git(dir, "rev-list", "--left-right", "--count", `${defaultRef}...${ref}`).catch(() => "0\t0");
        const [b, ah] = out.split(/\s+/);
        behind = Number(b) || 0;
        ahead = Number(ah) || 0;
      }
      const open = openAll.find((p) => p.branch === name);
      const oasis = link(open?.number ?? -1, name);
      return {
        name, sha: tip.sha, subject: tip.subject, date: tip.date, ahead, behind,
        presence: e.local && e.remote ? "both" : e.local ? "local" : "remote",
        is_default: name === repo.default_branch, current: name === status.branch,
        ...(open ? { pr: open.number } : {}), ...oasis,
      } satisfies RepoBranch;
    }));

    const commits = parseCommits(await git(dir, "log", `-n${COMMIT_LIMIT}`, "--format=%H%x1f%an%x1f%aI%x1f%s", defaultRef).catch(() => ""));
    const slug = remote ? repo.id : undefined;
    return {
      workspace, repo: repo.id, default_branch: repo.default_branch, github: remote && github_error === undefined,
      ...(github_error ? { github_error } : {}), ...(slug ? { url: `https://github.com/${slug}` } : {}),
      status, prs, ...(counts ? { counts } : {}), branches, commits, commits_from: defaultRef, default_behind, read_at: this.readAt(),
    };
  }

  /** One page of the "See all" list. The cursor is the number of rows already sent (gh has no offset). */
  async prs(a: { workspace: string; repo: string; state: "open" | "merged" | "closed"; cursor?: string; fresh?: boolean }): Promise<RepoPrPage> {
    const repo = this.find(a.workspace, a.repo);
    const offset = Math.max(0, Number.parseInt(a.cursor ?? "0", 10) || 0);
    return this.cached(`p|${a.workspace}|${a.repo}|${a.state}|${offset}`, a.fresh, async () => {
      const link = this.oasisLinks(a.workspace, repo.id);
      const rows = await this.deps.gh.listPrRows(repo.id, a.state, offset + PAGE_SIZE + 1);
      const page = rows.slice(offset, offset + PAGE_SIZE).map((r) => ({ ...r, ...link(r.number, r.branch) }));
      const more = rows.length > offset + PAGE_SIZE;
      return {
        workspace: a.workspace, repo: repo.id, state: a.state, prs: page,
        ...(more ? { next_cursor: String(offset + PAGE_SIZE) } : {}), read_at: this.readAt(),
      };
    });
  }

  async view(a: { workspace: string; repo: string; number: number; fresh?: boolean }): Promise<GhPrDetail> {
    const repo = this.find(a.workspace, a.repo);
    return this.cached(`v|${a.workspace}|${a.repo}|${a.number}`, a.fresh, async () => {
      const d = await this.deps.gh.prDetail(repo.id, a.number);
      return { ...d, ...this.oasisLinks(a.workspace, repo.id)(d.number, d.branch), workspace: a.workspace, repo: repo.id, read_at: this.readAt() };
    });
  }
}
