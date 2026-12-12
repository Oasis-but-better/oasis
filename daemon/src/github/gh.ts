// GitHub through the `gh` CLI, as the user. The runner is injected: tests pass a fake.

import type { FileChange, GhPrDetail, GhPrRow, GithubRepo, MergeMethod } from "../contract/index.ts";
import { CommandError, type Runner } from "./exec.ts";
import { git } from "./git.ts";

export interface ConditionalGetResult {
  status: number;
  etag?: string;
  body?: unknown;
}

export function parseHttpResponse(raw: string): ConditionalGetResult {
  const sep = raw.indexOf("\r\n\r\n");
  const sepLf = raw.indexOf("\n\n");
  const idx = sep !== -1 && (sepLf === -1 || sep < sepLf) ? sep : sepLf;
  const headerBlock = idx === -1 ? raw : raw.slice(0, idx);
  const bodyText = idx === -1 ? "" : raw.slice(idx + (idx === sep ? 4 : 2)).trim();
  const statusMatch = /^HTTP\/\S+\s+(\d{3})/im.exec(headerBlock);
  const status = statusMatch ? Number(statusMatch[1]) : 200;
  const etagMatch = /^etag:\s*(.+)$/im.exec(headerBlock);
  const etag = etagMatch?.[1]?.trim();
  if (status === 304) return { status: 304, ...(etag ? { etag } : {}) };
  let body: unknown;
  if (bodyText.length > 0) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      body = bodyText;
    }
  }
  return { status, ...(etag ? { etag } : {}), ...(body !== undefined ? { body } : {}) };
}

export interface OpenPrInput {
  /** Local checkout (or worktree) holding the branch. */
  cwd: string;
  repo: string;
  branch: string;
  base: string;
  title: string;
  body: string;
  /** PR content written by the worker: gh runs in `dir` with `--body-file` and one `--attach` per file. */
  content?: PrBodyFile;
}

export interface PrBodyFile {
  dir: string;
  bodyFile: string;
  attach: string[];
}

function bodyArgs(body: string | undefined, content: PrBodyFile | undefined): string[] {
  if (content) return ["--body-file", content.bodyFile, ...content.attach.flatMap((a) => ["--attach", a])];
  return body !== undefined ? ["--body", body] : [];
}

export interface PrSummary {
  number: number;
  title: string;
  branch: string;
  base: string;
  state: "open" | "merged" | "closed";
}

/** What `gh pr view` says about one PR, for the sync. */
export interface PrStatus {
  state: "open" | "merged" | "closed";
  url: string;
  checks?: "passing" | "failing" | "pending";
  review?: "approved" | "changes_requested" | "review_required";
}

interface CheckRun { status?: string; conclusion?: string; state?: string }

/** Folds GitHub's check rollup: any failure fails, else anything unfinished is pending. Skipped and neutral pass. */
export function rollupChecks(runs: CheckRun[]): PrStatus["checks"] {
  if (runs.length === 0) return undefined;
  const bad = ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"];
  const result = (r: CheckRun) => (r.conclusion || r.state || "").toUpperCase();
  if (runs.some((r) => bad.includes(result(r)))) return "failing";
  if (runs.some((r) => (r.status && r.status.toUpperCase() !== "COMPLETED") || ["PENDING", "EXPECTED", ""].includes(result(r)))) return "pending";
  return "passing";
}

export function parsePrNumber(url: string): number {
  const m = /\/pull\/(\d+)/.exec(url);
  if (!m) throw new Error(`cannot read a PR number from: ${url.trim().slice(0, 200)}`);
  return Number(m[1]);
}

/** Unified diff to per-file counts, each file with its hunk lines. */
export function parseDiff(text: string): FileChange[] {
  const files: FileChange[] = [];
  let cur: FileChange | null = null;
  let inHunk = false;
  for (const line of text.split("\n")) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      cur = { path: head[2] as string, added: 0, removed: 0, diff: [] };
      files.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@")) inHunk = true;
    if (!inHunk) continue;
    cur.diff?.push(line);
    if (line.startsWith("+")) cur.added++;
    else if (line.startsWith("-")) cur.removed++;
  }
  return files;
}

interface RawPrRow {
  number: number;
  title: string;
  author?: { login?: string } | null;
  state: string;
  isDraft?: boolean;
  headRefName: string;
  updatedAt: string;
  statusCheckRollup?: CheckRun[];
  reviewDecision?: string;
  url: string;
}

const PR_ROW_FIELDS = "number,title,author,state,isDraft,headRefName,updatedAt,statusCheckRollup,reviewDecision,url";

const REVIEW_DECISION = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" } as const;

function prState(s: string): GhPrRow["state"] {
  const l = s.toLowerCase();
  return l === "merged" ? "merged" : l === "closed" ? "closed" : "open";
}

/** One `gh pr list|view --json` row as the app's PR row (no Oasis link yet). */
export function toPrRow(r: RawPrRow): GhPrRow {
  const checks = rollupChecks(r.statusCheckRollup ?? []);
  const review = REVIEW_DECISION[r.reviewDecision as "APPROVED"];
  return {
    number: r.number, title: r.title, author: r.author?.login || "ghost", state: prState(r.state), draft: r.isDraft === true,
    branch: r.headRefName, updated_at: r.updatedAt, url: r.url, ...(checks ? { checks } : {}), ...(review ? { review } : {}),
  };
}

const REVIEW_STATE = { APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", COMMENTED: "commented", DISMISSED: "dismissed", PENDING: "pending" } as const;

export class GitHub {
  constructor(private readonly gh: Runner) {}

  /** The logins the signed-in user owns: their own and their organizations. Empty when `gh` cannot say. */
  async ownedLogins(): Promise<string[]> {
    try {
      const me = (await this.gh(["api", "user", "--jq", ".login"])).stdout.trim();
      if (!me) return [];
      const orgs = await this.gh(["api", "user/orgs", "--jq", ".[].login"]).then((r) => r.stdout.split("\n"), () => []);
      return [me, ...orgs].map((s) => s.trim().toLowerCase()).filter(Boolean);
    } catch {
      return [];
    }
  }

  /** A repo the user owns is cloned. Any other is forked with `--clone`, so `upstream` is set. When ownership is unknown: clone. */
  async cloneRepo(repo: string, dest: string, cwd: string): Promise<void> {
    const owned = await this.ownedLogins();
    const mine = owned.length === 0 || owned.includes((repo.split("/")[0] ?? "").toLowerCase());
    await (mine ? this.gh(["repo", "clone", repo, dest], { cwd }) : this.gh(["repo", "fork", repo, "--clone"], { cwd }));
  }

  /** Private unless told otherwise. Clones into `cwd/<name>`. */
  async createRepo(repo: string, cwd: string, opts: { private?: boolean } = {}): Promise<void> {
    await this.gh(["repo", "create", repo, opts.private === false ? "--public" : "--private", "--clone"], { cwd });
  }

  /** Create a GitHub repo from an existing local folder, attach `origin`, and push. */
  async createRepoFromSource(repo: string, cwd: string, opts: { private?: boolean } = {}): Promise<void> {
    await this.gh(["repo", "create", repo, opts.private === false ? "--public" : "--private", "--source", ".", "--remote", "origin", "--push"], { cwd });
  }

  /** All public & private repos the signed-in user owns, collaborates on, or belongs to via orgs. */
  async listUserRepos(login?: string): Promise<GithubRepo[]> {
    const jq = '.[] | {id: .full_name, name, owner: .owner.login, private, description: (.description // ""), default_branch: (.default_branch // "main"), updated_at, pushed_at, owner_type: .owner.type}';
    const { stdout } = await this.gh([
      "api", "--paginate", "user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100", "--jq", jq,
    ]);
    type Raw = {
      id: string;
      name: string;
      owner: string;
      private: boolean;
      description?: string;
      default_branch?: string;
      updated_at: string;
      pushed_at?: string;
      owner_type?: string;
    };
    const raw: Raw[] = [];
    const trimmed = stdout.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      const parsed = JSON.parse(trimmed) as Raw[];
      raw.push(...parsed);
    } else {
      for (const line of trimmed.split("\n")) {
        const s = line.trim();
        if (!s) continue;
        raw.push(JSON.parse(s) as Raw);
      }
    }
    const seen = new Set<string>();
    const out: GithubRepo[] = [];
    for (const r of raw) {
      if (!r.id || seen.has(r.id)) continue;
      seen.add(r.id);
      const owner = r.owner || r.id.split("/")[0] || "";
      const role: GithubRepo["role"] =
        r.owner_type === "Organization" ? "org"
          : login && owner.toLowerCase() === login.toLowerCase() ? "owner"
            : "collaborator";
      out.push({
        id: r.id,
        name: r.name || r.id.split("/")[1] || r.id,
        owner,
        private: Boolean(r.private),
        ...(r.description ? { description: r.description } : {}),
        default_branch: r.default_branch || "main",
        updated_at: r.updated_at || "",
        ...(r.pushed_at ? { pushed_at: r.pushed_at } : {}),
        role,
      });
    }
    return out;
  }

  /** GitHub has no single default: the first merge method the repo allows, squash first. */
  async defaultMergeMethod(repo: string): Promise<MergeMethod> {
    const { stdout } = await this.gh([
      "repo", "view", repo, "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed",
    ]);
    const s = JSON.parse(stdout) as { squashMergeAllowed?: boolean; mergeCommitAllowed?: boolean; rebaseMergeAllowed?: boolean };
    if (s.squashMergeAllowed) return "squash";
    if (s.mergeCommitAllowed) return "merge";
    if (s.rebaseMergeAllowed) return "rebase";
    return "squash";
  }

  /** Push the branch, then open the PR. Returns GitHub's PR number. */
  async openPr(i: OpenPrInput): Promise<number> {
    await git(i.cwd, "push", "-u", "origin", i.branch);
    const args = ["pr", "create", "--repo", i.repo, "--head", i.branch, "--base", i.base, "--title", i.title, ...bodyArgs(i.body, i.content)];
    try {
      const { stdout } = await this.gh(args, { cwd: i.content?.dir ?? i.cwd });
      return parsePrNumber(stdout);
    } catch (e) {
      // gh still opens the PR when only some attachments fail to upload, then exits non-zero.
      const open = i.content ? (await this.listPrs(i.repo).catch(() => [])).find((p) => p.branch === i.branch) : undefined;
      if (open) return open.number;
      throw e;
    }
  }

  /** Push, then refresh title or body when given. With `content`, gh runs in its directory and uploads the attachments. */
  async updatePr(i: { cwd: string; repo: string; number: number; branch: string; title?: string; body?: string; content?: PrBodyFile }): Promise<void> {
    // With lease: a worker's own rebase or a checkpoint revert rewrites the branch; a push nobody here saw still stops it.
    await git(i.cwd, "push", "--force-with-lease", "origin", i.branch);
    const args = ["pr", "edit", String(i.number), "--repo", i.repo];
    if (i.title !== undefined) args.push("--title", i.title);
    args.push(...bodyArgs(i.body, i.content));
    if (args.length > 5) await this.gh(args, { cwd: i.content?.dir ?? i.cwd });
  }

  async mergePr(repo: string, number: number, method: MergeMethod): Promise<void> {
    await this.gh(["pr", "merge", String(number), "--repo", repo, `--${method}`]);
  }

  /** Deletes a branch on GitHub (after its PR merged or closed). */
  async deleteBranch(repo: string, branch: string): Promise<void> {
    await this.gh(["api", "-X", "DELETE", `repos/${repo}/git/refs/heads/${branch}`]);
  }

  async closePr(repo: string, number: number): Promise<void> {
    await this.gh(["pr", "close", String(number), "--repo", repo]);
  }

  async listPrs(repo: string, state: "open" | "closed" | "merged" | "all" = "open"): Promise<PrSummary[]> {
    const { stdout } = await this.gh([
      "pr", "list", "--repo", repo, "--state", state, "--json", "number,title,headRefName,baseRefName,state",
    ]);
    const rows = JSON.parse(stdout) as { number: number; title: string; headRefName: string; baseRefName: string; state: string }[];
    return rows.map((r) => ({
      number: r.number,
      title: r.title,
      branch: r.headRefName,
      base: r.baseRefName,
      state: r.state.toLowerCase() === "merged" ? "merged" : r.state.toLowerCase() === "closed" ? "closed" : "open",
    }));
  }

  async viewPr(repo: string, number: number): Promise<PrStatus> {
    const { stdout } = await this.gh(["pr", "view", String(number), "--repo", repo, "--json", "state,url,statusCheckRollup,reviewDecision"]);
    const j = JSON.parse(stdout) as { state: string; url: string; statusCheckRollup?: CheckRun[]; reviewDecision?: string };
    const st = j.state.toLowerCase();
    const checks = rollupChecks(j.statusCheckRollup ?? []);
    const review = ({ APPROVED: "approved", CHANGES_REQUESTED: "changes_requested", REVIEW_REQUIRED: "review_required" } as const)[j.reviewDecision as "APPROVED"];
    return { state: st === "merged" ? "merged" : st === "closed" ? "closed" : "open", url: j.url, ...(checks ? { checks } : {}), ...(review ? { review } : {}) };
  }

  async diffPr(repo: string, number: number): Promise<FileChange[]> {
    const { stdout } = await this.gh(["pr", "diff", String(number), "--repo", repo]);
    return parseDiff(stdout);
  }

  /** Newest-first PRs from every author, up to `limit` (gh has no offset: the caller slices). */
  async listPrRows(repo: string, state: "open" | "merged" | "closed", limit: number): Promise<GhPrRow[]> {
    const { stdout } = await this.gh(["pr", "list", "--repo", repo, "--state", state, "--json", PR_ROW_FIELDS, "--limit", String(limit)]);
    return (JSON.parse(stdout) as RawPrRow[]).map(toPrRow);
  }

  /** Open, merged and closed totals in one read-only GraphQL query. */
  async prCounts(repo: string): Promise<{ open: number; merged: number; closed: number }> {
    const [owner, name] = repo.split("/");
    const query = "query($o:String!,$n:String!){repository(owner:$o,name:$n){open:pullRequests(states:OPEN){totalCount} merged:pullRequests(states:MERGED){totalCount} closed:pullRequests(states:CLOSED){totalCount}}}";
    const { stdout } = await this.gh(["api", "graphql", "-f", `query=${query}`, "-f", `o=${owner}`, "-f", `n=${name}`]);
    const r = (JSON.parse(stdout) as { data: { repository: Record<"open" | "merged" | "closed", { totalCount: number }> } }).data.repository;
    return { open: r.open.totalCount, merged: r.merged.totalCount, closed: r.closed.totalCount };
  }

  /** Conditional GET via `gh api -i` with `If-None-Match`. 304 responses are free against the rate limit. */
  async conditionalGet(path: string, etag?: string): Promise<ConditionalGetResult> {
    const args = ["api", "-i", ...(etag ? ["-H", `If-None-Match: ${etag}`] : []), path];
    try {
      const { stdout } = await this.gh(args);
      const res = parseHttpResponse(stdout);
      if (res.status === 304 && !res.etag && etag) res.etag = etag;
      return res;
    } catch (e) {
      if (e instanceof CommandError && e.stdout) {
        const res = parseHttpResponse(e.stdout);
        if (res.status === 304) {
          if (!res.etag && etag) res.etag = etag;
          return res;
        }
      }
      throw e;
    }
  }

  /** Any PR on the repo, read-only: body, files, check runs and reviews. */
  async prDetail(repo: string, number: number): Promise<Omit<GhPrDetail, "workspace" | "repo" | "read_at"> & { headSha?: string }> {
    const fields = `${PR_ROW_FIELDS},baseRefName,headRefOid,body,createdAt,additions,deletions,files,reviews`;
    const { stdout } = await this.gh(["pr", "view", String(number), "--repo", repo, "--json", fields]);
    const j = JSON.parse(stdout) as RawPrRow & {
      baseRefName: string; headRefOid?: string; body?: string; createdAt: string; additions?: number; deletions?: number;
      files?: { path: string; additions: number; deletions: number }[];
      reviews?: { author?: { login?: string } | null; state: string; submittedAt?: string }[];
    };
    const runs = (j.statusCheckRollup ?? []).map((r) => {
      const x = r as CheckRun & { name?: string; context?: string; detailsUrl?: string; targetUrl?: string };
      const result = rollupChecks([x]) ?? "pending";
      const url = x.detailsUrl || x.targetUrl;
      return { name: x.name || x.context || "check", result, ...(url ? { url } : {}) };
    });
    return {
      ...toPrRow(j), base: j.baseRefName, ...(j.headRefOid ? { headSha: j.headRefOid } : {}), body: j.body ?? "", created_at: j.createdAt, additions: j.additions ?? 0, deletions: j.deletions ?? 0,
      files: (j.files ?? []).map((f) => ({ path: f.path, added: f.additions, removed: f.deletions })),
      check_runs: runs,
      reviews: (j.reviews ?? []).map((r) => ({
        author: r.author?.login || "ghost", state: REVIEW_STATE[r.state as "APPROVED"] ?? "commented", ...(r.submittedAt ? { at: r.submittedAt } : {}),
      })),
    };
  }
}
