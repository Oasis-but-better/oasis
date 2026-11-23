import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PullRequest, Workspace } from "../contract/index.ts";
import { parseCommandFrame } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import type { Runner } from "./exec.ts";
import { GitHub } from "./gh.ts";
import { parseStatus, RepoReader } from "./overview.ts";
import { commitFile, harness, makeRemote, sh, tmp, writeDirty, type Harness } from "./testkit.ts";

const row = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n, title: `PR ${n}`, author: { login: n % 2 ? "ana" : "bo" }, state: "OPEN", isDraft: false, headRefName: `feat/${n}`,
  updatedAt: "2026-11-01T10:00:00Z", url: `https://github.com/you/pebble-api/pull/${n}`, reviewDecision: "APPROVED",
  statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "ci" }], ...extra,
});

let base: string;
let h: Harness;
let repoPath: string;
let calls: string[];
let openRows: unknown[];
let counts: { open: number; merged: number; closed: number };
let failGh = false;
let reader: RepoReader;

const fakeRunner: Runner = async (args) => {
  calls.push(args.join(" "));
  if (failGh) throw new Error("gh: not signed in");
  const lim = Number(args[args.indexOf("--limit") + 1]);
  if (args[0] === "pr" && args[1] === "list") {
    const state = args[args.indexOf("--state") + 1];
    const rows = state === "open" ? openRows : Array.from({ length: 30 }, (_, i) => row(200 - i, { state: state === "merged" ? "MERGED" : "CLOSED" }));
    return { stdout: JSON.stringify(rows.slice(0, lim)), stderr: "" };
  }
  if (args[0] === "api" && args[1] === "graphql") {
    return { stdout: JSON.stringify({ data: { repository: { open: { totalCount: counts.open }, merged: { totalCount: counts.merged }, closed: { totalCount: counts.closed } } } }), stderr: "" };
  }
  if (args[0] === "pr" && args[1] === "view") {
    return {
      stdout: JSON.stringify({
        ...row(Number(args[2])), baseRefName: "main", body: "Does a thing", createdAt: "2026-10-30T09:00:00Z", additions: 5, deletions: 2,
        files: [{ path: "a.ts", additions: 5, deletions: 2 }], reviews: [{ author: { login: "bo" }, state: "APPROVED", submittedAt: "2026-11-01T11:00:00Z" }],
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/1" }, { context: "lint", state: "SUCCESS", targetUrl: "https://ci/2" }],
      }),
      stderr: "",
    };
  }
  throw new Error(`unexpected gh call: ${args.join(" ")}`);
};

beforeEach(() => {
  base = tmp();
  h = harness();
  calls = [];
  failGh = false;
  openRows = Array.from({ length: 8 }, (_, i) => row(8 - i));
  counts = { open: 8, merged: 40, closed: 3 };
  const bare = makeRemote(base, "pebble-api");
  repoPath = join(base, "pebble", "pebble-api");
  sh(base, "clone", bare, repoPath);
  const ws: Workspace = {
    id: "pebble", name: "Pebble", folder: join(base, "pebble"), memory: [], agent_provider: "deepseek", worker_provider: "claude-code", archived: false,
    repos: [{ id: "you/pebble-api", workspace: "pebble", path: repoPath, check: null, default_branch: "main" }],
  };
  h.store.upsert("workspaces", "pebble", ws, "pebble");
  reader = new RepoReader({ store: h.store, gh: new GitHub(fakeRunner), clock: fixedClock() });
});
afterEach(() => h.close());

describe("parseStatus", () => {
  it("reads branch, upstream, ahead/behind and counts", () => {
    const s = parseStatus([
      "# branch.oid abc", "# branch.head feat/x", "# branch.upstream origin/feat/x", "# branch.ab +2 -1",
      "1 M. N... 100644 100644 100644 a b src/a.ts", "1 .M N... 100644 100644 100644 a b src/b.ts", "1 MM N... 100644 100644 100644 a b src/c.ts",
      "u UU N... 1 2 3 4 a b c d", "? new.txt",
    ].join("\n"));
    expect(s).toMatchObject({ branch: "feat/x", upstream: "origin/feat/x", ahead: 2, behind: 1, staged: 2, unstaged: 2, untracked: 1, conflicted: 1, clean: false });
    expect(parseStatus("# branch.head main\n").clean).toBe(true);
    expect(parseStatus("# branch.head (detached)\n").branch).toBe("HEAD");
  });
});

describe("repo.overview", () => {
  it("returns status, newest 5 open PRs with counts, branches and commits", async () => {
    sh(repoPath, "checkout", "-b", "feat/3");
    commitFile(repoPath, "f.txt", "x", "feature work");
    sh(repoPath, "checkout", "main");
    sh(repoPath, "branch", "local-only");
    sh(repoPath, "push", "origin", "feat/3");
    writeDirty(repoPath, "untracked.txt");
    const o = await reader.overview({ workspace: "pebble", repo: "you/pebble-api" });
    expect(o.status).toMatchObject({ branch: "main", ahead: 0, behind: 0, clean: false, untracked: 1 });
    expect(o.prs.map((p) => p.number)).toEqual([8, 7, 6, 5, 4]);
    expect(o.prs[0]).toMatchObject({ author: "bo", checks: "passing", review: "approved", draft: false, state: "open" });
    expect(o.counts).toEqual({ open: 8, merged: 40, closed: 3 });
    expect(o.github).toBe(true);
    const by = Object.fromEntries(o.branches.map((b) => [b.name, b]));
    expect(by.main).toMatchObject({ is_default: true, current: true, presence: "both" });
    expect(by["feat/3"]).toMatchObject({ presence: "both", ahead: 1, behind: 0, pr: 3, current: false });
    expect(by["local-only"]).toMatchObject({ presence: "local", ahead: 0 });
    expect(o.branches[0]?.name).toBe("main");
    expect(o.commits[0]).toMatchObject({ subject: "init", author: "Test" });
    expect(o.commits_from).toBe("origin/main");
    expect(o.default_behind).toBe(0);
    expect(o.url).toBe("https://github.com/you/pebble-api");
  });

  it("links Oasis PRs by number or head branch, and says when the checkout is behind origin", async () => {
    const pr = (id: number, extra: Partial<PullRequest>): PullRequest => ({
      id, workspace: "pebble", task: id + 10, repo: "you/pebble-api", title: "t", branch: `task/${id}`, summary: "", oasis_check: "", files: [], state: "open", touches_ui: false, ...extra,
    });
    h.store.upsert("prs", "1", pr(1, { number: 7 }), "pebble");
    h.store.upsert("prs", "2", pr(2, { branch: "feat/5" }), "pebble");
    const other = tmp();
    sh(other, "clone", sh(repoPath, "remote", "get-url", "origin"), "w");
    commitFile(join(other, "w"), "n.txt", "n", "someone else pushed");
    sh(join(other, "w"), "push", "origin", "main");
    sh(repoPath, "fetch", "origin");
    const o = await reader.overview({ workspace: "pebble", repo: "you/pebble-api" });
    expect(o.prs.find((p) => p.number === 7)).toMatchObject({ oasis_pr: 1, oasis_task: 11 });
    expect(o.prs.find((p) => p.number === 5)).toMatchObject({ oasis_pr: 2, oasis_task: 12 });
    expect(o.prs.find((p) => p.number === 6)?.oasis_pr).toBeUndefined();
    expect(o.status.behind).toBe(1); // the fetched origin/main moved
    expect(o.default_behind).toBe(1);
    expect(o.commits[0]?.subject).toBe("someone else pushed");
    sh(repoPath, "checkout", "-b", "work");
    expect((await reader.overview({ workspace: "pebble", repo: "you/pebble-api", fresh: true })).default_behind).toBe(1);
  });

  it("caches for 30 s, `fresh` and clear() skip the cache", async () => {
    const a = { workspace: "pebble", repo: "you/pebble-api" };
    const first = await reader.overview(a);
    const n = calls.length;
    expect(await reader.overview(a)).toBe(first);
    expect(calls.length).toBe(n);
    await reader.overview({ ...a, fresh: true });
    expect(calls.length).toBeGreaterThan(n);
    reader.clear();
    const m = calls.length;
    await reader.overview(a);
    expect(calls.length).toBeGreaterThan(m);
    expect(first.read_at).toMatch(/^\d{4}-/);
  });

  it("keeps the git parts when gh fails, and skips gh for a repo without a remote", async () => {
    failGh = true;
    const o = await reader.overview({ workspace: "pebble", repo: "you/pebble-api" });
    expect(o.github).toBe(false);
    expect(o.github_error).toContain("not signed in");
    expect(o.prs).toEqual([]);
    expect(o.commits.length).toBe(1);
    sh(repoPath, "remote", "remove", "origin");
    calls = [];
    const local = await reader.overview({ workspace: "pebble", repo: "you/pebble-api", fresh: true });
    expect(local.github_error).toBeUndefined();
    expect(local.url).toBeUndefined();
    expect(calls).toEqual([]);
    expect(local.commits_from).toBe("main");
  });

  it("refuses an unknown workspace or repo", async () => {
    await expect(reader.overview({ workspace: "nope", repo: "x" })).rejects.toThrow("unknown workspace");
    await expect(reader.overview({ workspace: "pebble", repo: "x" })).rejects.toThrow("unknown repo");
  });
});

describe("repo.prs and pr.view", () => {
  it("pages 20 at a time by cursor", async () => {
    const a = { workspace: "pebble", repo: "you/pebble-api", state: "merged" as const };
    const p1 = await reader.prs(a);
    expect(p1.prs).toHaveLength(20);
    expect(p1.prs[0]).toMatchObject({ number: 200, state: "merged" });
    expect(p1.next_cursor).toBe("20");
    const p2 = await reader.prs({ ...a, cursor: p1.next_cursor as string });
    expect(p2.prs.map((p) => p.number)).toEqual(Array.from({ length: 10 }, (_, i) => 180 - i));
    expect(p2.next_cursor).toBeUndefined();
    expect(calls.some((c) => c.includes("--state merged") && c.includes("--limit 21"))).toBe(true);
  });

  it("views a PR with files, check runs and reviews", async () => {
    h.store.upsert("prs", "9", { id: 9, workspace: "pebble", task: 19, repo: "you/pebble-api", number: 6, title: "t", branch: "x", summary: "", oasis_check: "", files: [], state: "open", touches_ui: false } satisfies PullRequest, "pebble");
    const d = await reader.view({ workspace: "pebble", repo: "you/pebble-api", number: 6 });
    expect(d).toMatchObject({ number: 6, base: "main", body: "Does a thing", additions: 5, deletions: 2, oasis_pr: 9, oasis_task: 19 });
    expect(d.files).toEqual([{ path: "a.ts", added: 5, removed: 2 }]);
    expect(d.check_runs).toEqual([{ name: "ci", result: "failing", url: "https://ci/1" }, { name: "lint", result: "passing", url: "https://ci/2" }]);
    expect(d.reviews[0]).toMatchObject({ author: "bo", state: "approved" });
  });

  it("only ever calls read commands on gh", async () => {
    await reader.overview({ workspace: "pebble", repo: "you/pebble-api" });
    await reader.prs({ workspace: "pebble", repo: "you/pebble-api", state: "open" });
    await reader.view({ workspace: "pebble", repo: "you/pebble-api", number: 1 });
    for (const c of calls) expect(c).toMatch(/^(pr list|pr view|api graphql)/);
  });
});

describe("contract guards", () => {
  it("accepts the three reads and rejects bad args", () => {
    const ok = (cmd: string, args: unknown) => parseCommandFrame({ type: "command", id: "1", cmd, args }).ok;
    expect(ok("repo.overview", { workspace: "w", repo: "a/b" })).toBe(true);
    expect(ok("repo.prs", { workspace: "w", repo: "a/b", state: "open", cursor: "20" })).toBe(true);
    expect(ok("repo.prs", { workspace: "w", repo: "a/b", state: "all" })).toBe(false);
    expect(ok("pr.view", { workspace: "w", repo: "a/b", number: 3 })).toBe(true);
    expect(ok("pr.view", { workspace: "w", repo: "a/b" })).toBe(false);
  });
});
