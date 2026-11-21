// GitHub through the `gh` CLI, as the user. The runner is injected: tests pass a fake.

import type { FileChange, MergeMethod } from "../contract/index.ts";
import type { Runner } from "./exec.ts";
import { git } from "./git.ts";

export interface OpenPrInput {
  /** Local checkout (or worktree) holding the branch. */
  cwd: string;
  repo: string;
  branch: string;
  base: string;
  title: string;
  body: string;
}

export interface PrSummary {
  number: number;
  title: string;
  branch: string;
  base: string;
  state: "open" | "merged" | "closed";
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

export class GitHub {
  constructor(private readonly gh: Runner) {}

  async cloneRepo(repo: string, dest: string, cwd: string): Promise<void> {
    await this.gh(["repo", "clone", repo, dest], { cwd });
  }

  /** Private unless told otherwise. Clones into `cwd/<name>`. */
  async createRepo(repo: string, cwd: string, opts: { private?: boolean } = {}): Promise<void> {
    await this.gh(["repo", "create", repo, opts.private === false ? "--public" : "--private", "--clone"], { cwd });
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
    const { stdout } = await this.gh(
      ["pr", "create", "--repo", i.repo, "--head", i.branch, "--base", i.base, "--title", i.title, "--body", i.body],
      { cwd: i.cwd },
    );
    return parsePrNumber(stdout);
  }

  /** The worker pushed again: push and refresh title and body. */
  async updatePr(i: { cwd: string; repo: string; number: number; branch: string; title?: string; body?: string }): Promise<void> {
    await git(i.cwd, "push", "origin", i.branch);
    const args = ["pr", "edit", String(i.number), "--repo", i.repo];
    if (i.title !== undefined) args.push("--title", i.title);
    if (i.body !== undefined) args.push("--body", i.body);
    if (args.length > 5) await this.gh(args, { cwd: i.cwd });
  }

  async mergePr(repo: string, number: number, method: MergeMethod): Promise<void> {
    await this.gh(["pr", "merge", String(number), "--repo", repo, `--${method}`]);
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

  async diffPr(repo: string, number: number): Promise<FileChange[]> {
    const { stdout } = await this.gh(["pr", "diff", String(number), "--repo", repo]);
    return parseDiff(stdout);
  }
}
