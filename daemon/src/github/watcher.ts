// Polls tracked GitHub repos with conditional GETs (If-None-Match) to detect external PR merges
// and human PR reviews/comments. Emits `post_merge` and `pr_review` state frames.

import { spawn } from "node:child_process";
import type { PostMergeReport, PrReviewSignal, Repo, Workspace } from "../contract/index.ts";
import { systemClock, type Bus, type BusTopics, type Clock } from "../core/index.ts";
import type { Store } from "../store/index.ts";
import { CommandError } from "./exec.ts";
import type { GitHub } from "./gh.ts";
import { listWorktrees } from "./git.ts";
import type { RepoReader } from "./overview.ts";
import { isGithubRepo, postMergeCleanup } from "./postMerge.ts";

export const WATCHER_POLL_MS = 90_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const HOOK_TIMEOUT_MS = 60_000;
const MAX_HOOK_BODY_CHARS = 2000;
export const AGENT_MARKER = "<!-- oasis-agent -->";

export type HookRunner = (command: string, cwd: string, env: Record<string, string>) => Promise<{ exitCode: number; output: string }>;

export function spawnHookRunner(timeoutMs = HOOK_TIMEOUT_MS): HookRunner {
  return (command, cwd, env) =>
    new Promise((resolve, reject) => {
      const child = spawn("sh", ["-lc", command], {
        cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...env },
      });
      const chunks: Buffer[] = [];
      let total = 0;
      const append = (c: Buffer) => {
        if (total >= 16 * 1024) return;
        const room = 16 * 1024 - total;
        chunks.push(c.length > room ? c.subarray(0, room) : c);
        total += Math.min(c.length, room);
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, output: Buffer.concat(chunks).toString("utf8").trimEnd() });
      });
    });
}

interface GhUser {
  login?: string;
  type?: string;
}

interface GhPull {
  number: number;
  state: string;
  merged_at?: string | null;
  html_url?: string;
  head?: { ref?: string; sha?: string };
}

interface GhIssueComment {
  id: number;
  user?: GhUser | null;
  body?: string;
  html_url?: string;
  issue_url?: string;
  created_at?: string;
}

interface GhPullComment {
  id: number;
  user?: GhUser | null;
  body?: string;
  html_url?: string;
  pull_request_url?: string;
  created_at?: string;
}

interface GhReview {
  id: number;
  user?: GhUser | null;
  body?: string;
  state?: string;
  html_url?: string;
  submitted_at?: string;
}

export function isHumanAuthor(user: GhUser | null | undefined, body: string | undefined): boolean {
  if (!user?.login) return false;
  if (user.type === "Bot") return false;
  if (user.login.toLowerCase().endsWith("[bot]")) return false;
  if (body && body.includes(AGENT_MARKER)) return false;
  return true;
}

function trailingNumber(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const m = /\/(\d+)$/.exec(url);
  return m ? Number(m[1]) : undefined;
}

function isPauseError(err: unknown): boolean {
  if (err instanceof CommandError) {
    if (err.code === "ENOENT") return true;
    const text = `${err.stderr}\n${err.message}`;
    return /not logged|gh auth login|authentication|401|403|could not resolve|network|timed out|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|offline/i.test(text);
  }
  if (err instanceof Error) {
    return /ENOENT|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|network|offline/i.test(err.message);
  }
  return false;
}

interface RepoPollState {
  seeded: boolean;
  pullsEtag?: string;
  issueCommentsEtag?: string;
  pullCommentsEtag?: string;
  reviewEtags: Map<number, string>;
  openPrs: Map<number, GhPull>;
  seenMergedPrs: Set<number>;
  seenSignals: Set<string>;
}

export interface GithubWatcherOptions {
  store: Store;
  bus: Bus<BusTopics>;
  gh: GitHub;
  repos?: RepoReader;
  clock?: Clock;
  pollMs?: number;
  isSkillsRepo?: (repo: Repo) => boolean;
  skillsSync?: () => Promise<{ ok: boolean; error?: string }>;
  getReviewHook?: () => string | undefined;
  runHook?: HookRunner;
  onPostMerge?: (report: PostMergeReport) => void;
  log?: (line: string) => void;
  timers?: {
    set?: (fn: () => void, ms: number) => { unref?: () => void };
    clear?: (h: never) => void;
  };
}

export class GithubWatcher {
  private readonly clock: Clock;
  private readonly pollMs: number;
  private readonly startedAtIso: string;
  private readonly repoStates = new Map<string, RepoPollState>();
  private readonly activeHooks = new Set<string>();
  private readonly hookPromises = new Set<Promise<void>>();
  private failures = 0;
  private pausedUntil = 0;
  private pausedLogged = false;
  private running = false;
  private timerStop: (() => void) | undefined;

  constructor(private readonly opts: GithubWatcherOptions) {
    this.clock = opts.clock ?? systemClock;
    this.pollMs = opts.pollMs ?? WATCHER_POLL_MS;
    this.startedAtIso = this.clock.now().toISOString();
  }

  start(): () => void {
    if (this.timerStop) return this.timerStop;
    const set = this.opts.timers?.set ?? ((fn, ms) => setInterval(fn, ms));
    const clear = this.opts.timers?.clear ?? ((h: never) => clearInterval(h as ReturnType<typeof setInterval>));
    const handle = set(() => void this.pollOnce().catch(() => undefined), this.pollMs);
    handle.unref?.();
    this.timerStop = () => {
      clear(handle as never);
      this.timerStop = undefined;
    };
    return this.timerStop;
  }

  stop(): void {
    this.timerStop?.();
  }

  get paused(): boolean {
    return this.failures > 0 && this.clock.now().getTime() < this.pausedUntil;
  }

  /** Waits for any in-flight review hook commands to finish (used by tests). */
  async whenIdle(): Promise<void> {
    await Promise.all([...this.hookPromises]);
  }

  private stateFor(repoKey: string): RepoPollState {
    let s = this.repoStates.get(repoKey);
    if (!s) {
      s = {
        seeded: false,
        reviewEtags: new Map(),
        openPrs: new Map(),
        seenMergedPrs: new Set(),
        seenSignals: new Set(),
      };
      this.repoStates.set(repoKey, s);
    }
    return s;
  }

  async pollOnce(): Promise<void> {
    if (this.running) return;
    const nowMs = this.clock.now().getTime();
    if (this.pausedUntil > 0 && nowMs < this.pausedUntil) return;

    this.running = true;
    try {
      const workspaces = this.opts.store.list<Workspace>("workspaces").filter((w) => !w.archived);
      const targets: Repo[] = [];
      for (const ws of workspaces) {
        for (const r of ws.repos ?? []) {
          if (isGithubRepo(r)) targets.push(r);
        }
      }
      if (targets.length === 0) return;

      for (const repo of targets) {
        await this.pollRepo(repo);
      }

      if (this.failures > 0) {
        this.failures = 0;
        this.pausedUntil = 0;
        if (this.pausedLogged) {
          this.pausedLogged = false;
          this.opts.log?.("github watcher resumed");
        }
      }
    } catch (err) {
      if (isPauseError(err)) {
        this.failures++;
        const backoff = Math.min(MAX_BACKOFF_MS, this.pollMs * 2 ** Math.min(this.failures - 1, 4));
        this.pausedUntil = this.clock.now().getTime() + backoff;
        if (!this.pausedLogged) {
          this.pausedLogged = true;
          this.opts.log?.(`github watcher paused (${err instanceof Error ? err.message : String(err)})`);
        }
      } else {
        this.opts.log?.(`github watcher error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.running = false;
    }
  }

  private async pollRepo(repo: Repo): Promise<void> {
    const st = this.stateFor(`${repo.workspace}|${repo.id}`);
    const firstPoll = !st.seeded;

    const pullsRes = await this.opts.gh.conditionalGet(
      `repos/${repo.id}/pulls?state=all&sort=updated&direction=desc&per_page=20`,
      st.pullsEtag,
    );
    if (pullsRes.etag) st.pullsEtag = pullsRes.etag;

    if (pullsRes.status !== 304 && Array.isArray(pullsRes.body)) {
      st.openPrs.clear();
      const pulls = pullsRes.body as GhPull[];
      for (const pr of pulls) {
        if (pr.state === "open") {
          st.openPrs.set(pr.number, pr);
        } else if (pr.merged_at) {
          if (firstPoll) {
            st.seenMergedPrs.add(pr.number);
          } else if (!st.seenMergedPrs.has(pr.number)) {
            st.seenMergedPrs.add(pr.number);
            await this.handleMergedPr(repo, pr);
          }
        }
      }
    }

    if (st.openPrs.size > 0) {
      await this.pollCommentsAndReviews(repo, st, st.openPrs, firstPoll);
    }

    st.seeded = true;
  }

  private async handleMergedPr(repo: Repo, pr: GhPull): Promise<void> {
    const branch = pr.head?.ref;
    if (!branch) return;
    const report = await postMergeCleanup({
      repo,
      prNumber: pr.number,
      branch,
      ...(pr.head?.sha ? { headSha: pr.head.sha } : {}),
      gh: this.opts.gh,
      deleteRemote: false,
      ...(this.opts.isSkillsRepo ? { isSkillsRepo: this.opts.isSkillsRepo(repo) } : {}),
      ...(this.opts.skillsSync ? { skillsSync: this.opts.skillsSync } : {}),
      clock: this.clock,
    });
    this.opts.onPostMerge?.(report);
    this.opts.bus.emit("state", { entity: "post_merge", id: report.id, value: report });

    if (this.opts.repos) {
      this.opts.repos.clear();
      const overview = await this.opts.repos.overview({ workspace: repo.workspace, repo: repo.id, fresh: true }).catch(() => undefined);
      if (overview) this.opts.bus.emit("state", { entity: "repo_overview", id: `${repo.workspace}|${repo.id}`, value: overview });
      const detail = await this.opts.repos.view({ workspace: repo.workspace, repo: repo.id, number: pr.number, fresh: true }).catch(() => undefined);
      if (detail) this.opts.bus.emit("state", { entity: "gh_pr", id: `${repo.workspace}|${repo.id}|${pr.number}`, value: detail });
    }
  }

  private async pollCommentsAndReviews(
    repo: Repo,
    st: RepoPollState,
    openPrs: Map<number, GhPull>,
    firstPoll: boolean,
  ): Promise<void> {
    const since = encodeURIComponent(this.startedAtIso);
    const worktrees = await listWorktrees(repo.path).catch(() => []);
    const pathForBranch = (branch: string | undefined): string =>
      (branch && worktrees.find((w) => w.branch === branch)?.path) || repo.path;

    // 1. Issue comments on the repo (covers PR conversation comments)
    const icRes = await this.opts.gh.conditionalGet(
      `repos/${repo.id}/issues/comments?sort=updated&direction=desc&per_page=30&since=${since}`,
      st.issueCommentsEtag,
    );
    if (icRes.etag) st.issueCommentsEtag = icRes.etag;
    if (icRes.status !== 304 && Array.isArray(icRes.body)) {
      for (const c of icRes.body as GhIssueComment[]) {
        const key = `ic-${c.id}`;
        const prNum = trailingNumber(c.issue_url);
        const pr = prNum !== undefined ? openPrs.get(prNum) : undefined;
        if (!pr) continue;
        if (firstPoll || (c.created_at && c.created_at < this.startedAtIso)) {
          st.seenSignals.add(key);
          continue;
        }
        if (st.seenSignals.has(key)) continue;
        st.seenSignals.add(key);
        if (!isHumanAuthor(c.user, c.body)) continue;
        await this.recordReviewSignal({
          repo,
          pr,
          key,
          author: c.user!.login!,
          url: c.html_url || pr.html_url || "",
          body: c.body ?? "",
          createdAt: c.created_at ?? this.clock.now().toISOString(),
          path: pathForBranch(pr.head?.ref),
        });
      }
    }

    // 2. PR review comments (inline code comments)
    const rcRes = await this.opts.gh.conditionalGet(
      `repos/${repo.id}/pulls/comments?sort=updated&direction=desc&per_page=30&since=${since}`,
      st.pullCommentsEtag,
    );
    if (rcRes.etag) st.pullCommentsEtag = rcRes.etag;
    if (rcRes.status !== 304 && Array.isArray(rcRes.body)) {
      for (const c of rcRes.body as GhPullComment[]) {
        const key = `rc-${c.id}`;
        const prNum = trailingNumber(c.pull_request_url);
        const pr = prNum !== undefined ? openPrs.get(prNum) : undefined;
        if (!pr) continue;
        if (firstPoll || (c.created_at && c.created_at < this.startedAtIso)) {
          st.seenSignals.add(key);
          continue;
        }
        if (st.seenSignals.has(key)) continue;
        st.seenSignals.add(key);
        if (!isHumanAuthor(c.user, c.body)) continue;
        await this.recordReviewSignal({
          repo,
          pr,
          key,
          author: c.user!.login!,
          url: c.html_url || pr.html_url || "",
          body: c.body ?? "",
          createdAt: c.created_at ?? this.clock.now().toISOString(),
          path: pathForBranch(pr.head?.ref),
        });
      }
    }

    // 3. Reviews on each open PR
    for (const [prNum, pr] of openPrs) {
      const revRes = await this.opts.gh.conditionalGet(
        `repos/${repo.id}/pulls/${prNum}/reviews?per_page=30`,
        st.reviewEtags.get(prNum),
      );
      if (revRes.etag) st.reviewEtags.set(prNum, revRes.etag);
      if (revRes.status === 304 || !Array.isArray(revRes.body)) continue;
      for (const r of revRes.body as GhReview[]) {
        const key = `rv-${r.id}`;
        if (firstPoll || (r.submitted_at && r.submitted_at < this.startedAtIso)) {
          st.seenSignals.add(key);
          continue;
        }
        if (st.seenSignals.has(key)) continue;
        st.seenSignals.add(key);
        if (!isHumanAuthor(r.user, r.body)) continue;
        const body = r.body?.trim() ? r.body : (r.state ?? "REVIEW");
        await this.recordReviewSignal({
          repo,
          pr,
          key,
          author: r.user!.login!,
          url: r.html_url || pr.html_url || "",
          body,
          createdAt: r.submitted_at ?? this.clock.now().toISOString(),
          path: pathForBranch(pr.head?.ref),
        });
      }
    }
  }

  private async recordReviewSignal(input: {
    repo: Repo;
    pr: GhPull;
    key: string;
    author: string;
    url: string;
    body: string;
    createdAt: string;
    path: string;
  }): Promise<void> {
    const { repo, pr, key, author, url, body, createdAt, path } = input;
    const signal: PrReviewSignal = {
      id: `${repo.workspace}|${repo.id}|${pr.number}|${key}`,
      workspace: repo.workspace,
      repo: repo.id,
      pr_number: pr.number,
      branch: pr.head?.ref ?? "",
      path,
      author,
      url,
      excerpt: body.replace(/\s+/g, " ").trim().slice(0, 140),
      created_at: createdAt,
    };
    this.opts.store.upsert("pr_reviews", signal.id, signal, signal.workspace);
    this.opts.bus.emit("state", { entity: "pr_review", id: signal.id, value: signal });

    const hookCmd = this.opts.getReviewHook?.()?.trim();
    if (!hookCmd) return;

    const lockKey = `${repo.id}#${pr.number}`;
    if (this.activeHooks.has(lockKey)) return;
    this.activeHooks.add(lockKey);
    const runHook = this.opts.runHook ?? spawnHookRunner();
    const env: Record<string, string> = {
      OASIS_PR_NUMBER: String(pr.number),
      OASIS_PR_BRANCH: signal.branch,
      OASIS_REPO: repo.id,
      OASIS_WORKSPACE: repo.workspace,
      OASIS_PR_URL: pr.html_url ?? url,
      OASIS_COMMENT_URL: url,
      OASIS_COMMENT_AUTHOR: author,
      OASIS_COMMENT_BODY: body.slice(0, MAX_HOOK_BODY_CHARS),
      OASIS_AGENT_MARKER: AGENT_MARKER,
    };
    const p = runHook(hookCmd, path, env)
      .then(() => undefined, (e) => {
        this.opts.log?.(`reviewHook failed for ${lockKey}: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => {
        this.activeHooks.delete(lockKey);
        this.hookPromises.delete(p);
      });
    this.hookPromises.add(p);
  }
}
