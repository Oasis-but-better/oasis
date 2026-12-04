// Handover git plumbing (docs/spec-m2-multi-mac.md 4.3). `save` puts a workspace's work on a carrier branch on
// origin without touching the tree, the index, HEAD or any local branch. `receive` fetches it on another Mac and
// puts it on the source's branch name, the uncommitted part left uncommitted. Argv arrays only, no shell.

import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  HandoffDirtyRepo, HandoffReceiveResult, HandoffReceivedRepo, HandoffRepo, HandoffSaved, Repo, RepoLocalStatus, Workspace, WorkspaceStatus,
} from "../contract/index.ts";
import type { Clock } from "../core/index.ts";
import { CommandError, execRunner } from "./exec.ts";

export const HANDOFF_CODES = [
  "unknown_workspace", "handoff_nothing", "handoff_run_active", "handoff_no_origin", "handoff_auth_failed", "handoff_push_rejected",
  "handoff_push_failed", "handoff_file_too_large", "handoff_unknown_repo", "handoff_fetch_failed", "handoff_commit_mismatch",
  "handoff_branch_exists", "handoff_checkout_failed",
] as const;
export type HandoffCode = (typeof HANDOFF_CODES)[number];

/** The `error` of the ack starts with the code. A redacted one-line `: detail` may follow. */
export class HandoffError extends Error {
  constructor(readonly code: HandoffCode, detail?: string) {
    super(detail ? `${code}: ${oneLine(detail)}` : code);
  }
}

const oneLine = (s: string, max = 1000): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

export const MAX_FILE_BYTES = 50 * 1024 * 1024;
const NET_TIMEOUT_MS = 300_000;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_OPTIONAL_LOCKS: "0" };
const run = execRunner("git");

interface GitOpts {
  env?: Record<string, string>;
  timeoutMs?: number;
}

/** Runs git in `cwd`. The output is raw (not trimmed). A non-zero exit throws a `CommandError`. */
async function g(cwd: string, args: string[], o: GitOpts = {}): Promise<string> {
  return (await run(args, { cwd, env: { ...GIT_ENV, ...(o.env ?? {}) }, ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}) })).stdout;
}

/** Like `g`, but a failure gives `undefined`. */
async function gTry(cwd: string, args: string[], o: GitOpts = {}): Promise<string | undefined> {
  try {
    return await g(cwd, args, o);
  } catch {
    return undefined;
  }
}

const errText = (e: unknown): string => (e instanceof CommandError ? `${e.stderr}\n${e.stdout}` : e instanceof Error ? e.message : String(e));
const firstLine = (s: string): string => s.split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
const AUTH_RE = /Authentication failed|could not read (?:Username|Password)|Permission denied|\b403\b/i;

/** `YYYYMMDD-HHMMSSZ`, UTC. */
export function stamp(d: Date): string {
  const iso = d.toISOString();
  return `${iso.slice(0, 10).replaceAll("-", "")}-${iso.slice(11, 19).replaceAll(":", "")}Z`;
}

export const isGithubRepoId = (repo: Repo): boolean => !repo.id.startsWith("local/") && repo.id.includes("/");

export interface HandoffEnv {
  dataDir: string;
  machine: { id: string; name: string };
  clock: Clock;
  /** Test override of the 50 MB limit. */
  maxFileBytes?: number;
}

// ---- Snapshot (save steps 3 to 6, shared with the target's `save_local`) ----

async function emptyTreeOf(path: string): Promise<string> {
  return (await g(path, ["hash-object", "-t", "tree", "/dev/null"])).trim();
}

/** Author and committer from the repo's git config, else `Oasis <oasis@<machine id>.local>`. */
async function identityEnv(path: string, machineId: string): Promise<Record<string, string>> {
  const a = await gTry(path, ["var", "GIT_AUTHOR_IDENT"]);
  const c = await gTry(path, ["var", "GIT_COMMITTER_IDENT"]);
  if (a !== undefined && c !== undefined) return {};
  const email = `oasis@${machineId}.local`;
  return { GIT_AUTHOR_NAME: "Oasis", GIT_COMMITTER_NAME: "Oasis", GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_EMAIL: email };
}

/** A private temp dir under `<data>/handoff/<uuid>`. */
function tempDir(dataDir: string): string {
  const dir = join(dataDir, "handoff", randomUUID());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/** The working tree as a tree object, built in a temporary index. The real index and its lock are never touched. */
async function snapshotTree(path: string, tmp: string, base: string | undefined): Promise<string> {
  const env = { GIT_INDEX_FILE: join(tmp, "index") };
  await g(path, base ? ["read-tree", "HEAD"] : ["read-tree", "--empty"], { env });
  await g(path, ["add", "-A", "--", "."], { env });
  return (await g(path, ["write-tree"], { env })).trim();
}

/** Fails with `handoff_file_too_large` when a blob the snapshot adds or changes is over the limit. */
async function checkSizes(path: string, tmp: string, base: string | undefined, limit: number): Promise<void> {
  const env = { GIT_INDEX_FILE: join(tmp, "index") };
  const raw = await g(path, ["diff-index", "--cached", "--raw", "-z", "--no-renames", "--diff-filter=AM", base ?? (await emptyTreeOf(path))], { env });
  const parts = raw.split("\0");
  const blobs: { sha: string; file: string }[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const f = parts[i]!.slice(1).split(" ");
    const mode = f[1];
    const sha = f[3];
    if (!sha || mode === "160000") continue; // a gitlink is no blob
    blobs.push({ sha, file: parts[i + 1]! });
  }
  const big: string[] = [];
  for (let i = 0; i < blobs.length; i += 8) {
    await Promise.all(
      blobs.slice(i, i + 8).map(async (b) => {
        if (Number((await g(path, ["cat-file", "-s", b.sha])).trim()) > limit) big.push(b.file);
      }),
    );
  }
  if (big.length > 0) {
    big.sort();
    throw new HandoffError("handoff_file_too_large", `${big.slice(0, 10).join(", ")}${big.length > 10 ? ` (+${big.length - 10} more)` : ""}`);
  }
}

async function commitTree(path: string, tmp: string, tree: string, base: string | undefined, message: string, machineId: string): Promise<string> {
  const file = join(tmp, "message");
  writeFileSync(file, message);
  const env = await identityEnv(path, machineId);
  return (await g(path, ["commit-tree", tree, ...(base ? ["-p", base] : []), "-F", file], { env })).trim();
}

/** Deletes `refs/remotes/origin/<branch>` when it exists. Best effort. */
async function dropTracking(path: string, branch: string): Promise<void> {
  const ref = `refs/remotes/origin/${branch}`;
  if ((await gTry(path, ["rev-parse", "--verify", "-q", ref])) !== undefined) await gTry(path, ["update-ref", "-d", ref]);
}

// ---- Save ----

export interface SaveDeps extends HandoffEnv {
  /** A run of a thread in the workspace is `queued` or `running`. */
  runActive(workspace: string): boolean;
}

function mapPushError(e: unknown): "auth" | "rejected" | "failed" {
  const t = errText(e);
  if (AUTH_RE.test(t)) return "auth";
  if (/\[rejected\]|already exists/.test(t)) return "rejected";
  return "failed";
}

export async function saveHandoff(deps: SaveDeps, ws: Workspace, only?: string[]): Promise<HandoffSaved> {
  const known = new Set(ws.repos.map((r) => r.id));
  for (const id of only ?? []) if (!known.has(id)) throw new HandoffError("handoff_unknown_repo", id);
  if (deps.runActive(ws.id)) throw new HandoffError("handoff_run_active", `a run of ${ws.id} is queued or running`);

  const now = deps.clock.now();
  let branch = `oasis/handoff/${ws.id}-${stamp(now)}`;
  const repos: HandoffRepo[] = [];
  const skipped: HandoffSaved["skipped"] = [];
  let branchFixed = false;
  const limit = deps.maxFileBytes ?? MAX_FILE_BYTES;

  for (const repo of ws.repos) {
    if (only && !only.includes(repo.id)) continue;
    if (!isGithubRepoId(repo)) {
      skipped.push({ repo: repo.id, reason: "not_github" });
      continue;
    }
    const tmp = tempDir(deps.dataDir);
    try {
      const path = repo.path;
      if ((await gTry(path, ["remote", "get-url", "origin"])) === undefined) throw new HandoffError("handoff_no_origin", repo.id);
      const base = (await gTry(path, ["rev-parse", "-q", "--verify", "HEAD"]))?.trim() || undefined;
      const sourceBranch = (await gTry(path, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() || undefined;
      const tree = await snapshotTree(path, tmp, base);
      await checkSizes(path, tmp, base, limit);

      let commit: string;
      let kind: HandoffRepo["kind"];
      if (base && tree === (await g(path, ["rev-parse", `${base}^{tree}`])).trim()) {
        if ((await g(path, ["branch", "-r", "--contains", base])).trim()) {
          skipped.push({ repo: repo.id, reason: "clean" });
          continue;
        }
        commit = base;
        kind = "head";
      } else if (!base && tree === (await emptyTreeOf(path))) {
        skipped.push({ repo: repo.id, reason: "clean" });
        continue;
      } else {
        const message = `Oasis handoff from ${deps.machine.name}\n\nWorkspace: ${ws.id}\nSource branch: ${sourceBranch ?? "detached"}\nBase: ${base ?? "none"}\n`;
        commit = await commitTree(path, tmp, tree, base, message, deps.machine.id);
        kind = "snapshot";
      }

      // Never `--force`. Hooks run, so a pre-push hook also carries Git LFS objects.
      const push = (name: string) => g(path, ["push", "--porcelain", "origin", `${commit}:refs/heads/${name}`], { timeoutMs: NET_TIMEOUT_MS });
      try {
        await push(branch);
      } catch (e) {
        const why = mapPushError(e);
        if (why === "auth") throw new HandoffError("handoff_auth_failed", firstLine(errText(e)));
        if (why === "failed") throw new HandoffError("handoff_push_failed", firstLine(errText(e)));
        // A name clash: once more with `-2`. Not after another repo went out under the first name.
        if (branchFixed) throw new HandoffError("handoff_push_rejected", `${branch} exists on origin of ${repo.id}`);
        const retry = `${branch}-2`;
        try {
          await push(retry);
          branch = retry;
        } catch (e2) {
          const why2 = mapPushError(e2);
          if (why2 === "auth") throw new HandoffError("handoff_auth_failed", firstLine(errText(e2)));
          if (why2 === "failed") throw new HandoffError("handoff_push_failed", firstLine(errText(e2)));
          throw new HandoffError("handoff_push_rejected", `${branch} and ${retry} exist on origin of ${repo.id}`);
        }
      }
      branchFixed = true;
      // The push also made `refs/remotes/origin/<branch>` here. Left alone it would make the saved commits look
      // pushed to every later "is this repo clean" check.
      await dropTracking(path, branch);
      repos.push({ repo: repo.id, commit, ...(base ? { base } : {}), ...(sourceBranch ? { source_branch: sourceBranch } : {}), kind });
    } catch (e) {
      // A save that stops half way rolls nothing back: the branches already pushed stay, and the error says so.
      if (e instanceof HandoffError && repos.length > 0) throw new HandoffError(e.code, `${e.message.slice(e.code.length).replace(/^: /, "")} (already pushed as ${branch}: ${repos.map((r) => r.repo).join(", ")})`);
      throw e;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (repos.length === 0) throw new HandoffError("handoff_nothing");
  return { workspace: ws.id, branch, created_at: now.toISOString(), repos, skipped };
}

// ---- Receive ----

export interface ReceiveDeps extends SaveDeps {
  /** Test hook: runs before a repo is changed in steps 5 and 6. */
  beforeChange?(repo: string): void | Promise<void>;
}

export interface ReceiveArgs {
  branch: string;
  repos: HandoffRepo[];
  save_local?: boolean;
}

interface Plan {
  repo: Repo;
  want: HandoffRepo;
  dirty: string[];
  target: string;
  /** Where the target branch must point (`undefined`: an unborn source). */
  head: string | undefined;
  action: "create" | "same" | "ff" | "orphan";
}

const statusLines = async (path: string): Promise<string[]> =>
  (await g(path, ["status", "--porcelain=v1", "-uall"])).split("\n").filter((l) => l.length > 0);

const currentBranch = async (path: string): Promise<string | undefined> => (await gTry(path, ["symbolic-ref", "-q", "--short", "HEAD"]))?.trim() || undefined;

export async function receiveHandoff(deps: ReceiveDeps, ws: Workspace, args: ReceiveArgs): Promise<HandoffReceiveResult> {
  const fetched: string[] = [];
  try {
    return await receive(deps, ws, args, fetched);
  } finally {
    // The carrier's remote-tracking ref never stays: a failed receive leaves the branch on origin, not a ref here.
    for (const path of fetched) await dropTracking(path, args.branch);
  }
}

/** Paths (NUL-separated output) as a list. */
const zList = (raw: string): string[] => raw.split("\0").filter((l) => l.length > 0);

const realOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

const isDir = (abs: string): boolean => {
  try {
    return lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
};

const isNonDir = (abs: string): boolean => {
  try {
    return !lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
};

/** Tree paths in `commits` that clash with an existing ignored file or folder on `path`. */
async function ignoredClash(path: string, commits: string[]): Promise<string[]> {
  const treeSet = new Set<string>();
  for (const c of new Set(commits)) {
    for (const f of zList(await g(path, ["ls-tree", "-r", "--name-only", "-z", c]))) treeSet.add(f);
  }
  const treePaths = [...treeSet];
  if (treePaths.length === 0) return [];

  const ignoreCase = (await gTry(path, ["config", "--bool", "core.ignorecase"]))?.trim() === "true";
  const prefix = ignoreCase ? ":(icase,literal)" : ":(literal)";
  const norm = (s: string) => {
    const nfc = s.normalize("NFC");
    return ignoreCase ? nfc.toLowerCase() : nfc;
  };

  const dirPaths: string[] = [];
  const fileCheckPaths: string[] = [];
  const ancSeen = new Set<string>();
  for (const t of treePaths) {
    if (isDir(join(path, t))) dirPaths.push(t);
    else fileCheckPaths.push(t);
    let idx = t.indexOf("/");
    while (idx !== -1) {
      const anc = t.slice(0, idx);
      if (!treeSet.has(anc) && !ancSeen.has(anc)) {
        ancSeen.add(anc);
        if (isNonDir(join(path, anc))) fileCheckPaths.push(anc);
      }
      idx = t.indexOf("/", idx + 1);
    }
  }

  const MAX_BATCH_PATHS = 500;
  const MAX_BATCH_BYTES = 64 * 1024;
  const ignored: string[] = [];
  const query = async (paths: string[], dirFlag: boolean) => {
    let i = 0;
    while (i < paths.length) {
      const chunk: string[] = [];
      let bytes = 0;
      while (i < paths.length && chunk.length < MAX_BATCH_PATHS) {
        const arg = `${prefix}${paths[i]}`;
        const argBytes = Buffer.byteLength(arg) + 1;
        if (chunk.length > 0 && bytes + argBytes > MAX_BATCH_BYTES) break;
        chunk.push(arg);
        bytes += argBytes;
        i++;
      }
      const args = ["ls-files", "-o", "-i", "--exclude-standard", ...(dirFlag ? ["--directory"] : []), "-z", "--", ...chunk];
      for (const hit of zList(await g(path, args))) ignored.push(hit.replace(/\/+$/, ""));
    }
  };
  if (dirPaths.length > 0) await query(dirPaths, true);
  if (fileCheckPaths.length > 0) await query(fileCheckPaths, false);
  if (ignored.length === 0) return [];

  const ignNorm = ignored.map(norm);
  const matched = treePaths.filter((t) => {
    const nt = norm(t);
    return ignNorm.some((nc) => nt === nc || nt.startsWith(`${nc}/`) || nc.startsWith(`${nt}/`));
  });
  return (matched.length > 0 ? matched : [...new Set(ignored)]).sort();
}

/** The worktree other than `path` that has `refs/heads/<branch>` checked out, if any. */
async function otherWorktree(path: string, branch: string): Promise<string | undefined> {
  const raw = (await gTry(path, ["worktree", "list", "--porcelain"])) ?? "";
  const self = realOr(path);
  for (const block of raw.split("\n\n")) {
    const lines = block.split("\n");
    const wt = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (wt && lines.includes(`branch refs/heads/${branch}`) && realOr(wt) !== self) return wt;
  }
  return undefined;
}

async function receive(deps: ReceiveDeps, ws: Workspace, args: ReceiveArgs, fetched: string[]): Promise<HandoffReceiveResult> {
  const now = deps.clock.now();
  const plans: Plan[] = [];

  // 1. Every repo is checked before any is changed.
  for (const want of args.repos) {
    const repo = ws.repos.find((r) => r.id === want.repo);
    if (!repo) throw new HandoffError("handoff_unknown_repo", want.repo);
  }
  if (deps.runActive(ws.id)) throw new HandoffError("handoff_run_active", `a run of ${ws.id} is queued or running`);
  for (const want of args.repos) {
    const repo = ws.repos.find((r) => r.id === want.repo)!;
    plans.push({ repo, want, dirty: await statusLines(repo.path), target: "", head: undefined, action: "create" });
  }
  const dirty: HandoffDirtyRepo[] = [];
  for (const p of plans) {
    if (p.dirty.length === 0) continue;
    const branch = await currentBranch(p.repo.path);
    const untracked = p.dirty.filter((l) => l.startsWith("??")).length;
    dirty.push({ repo: p.repo.id, ...(branch ? { branch } : {}), changed: p.dirty.length - untracked, untracked });
  }
  if (dirty.length > 0 && !args.save_local) return { received: false, dirty };

  // 3 to 5 (checks). Fetch and compare every carrier commit and decide the target branch, so no repo is saved or
  // changed before they all pass. Fetching only adds a remote-tracking ref.
  for (const p of plans) {
    const path = p.repo.path;
    fetched.push(path);
    try {
      await g(path, ["fetch", "--no-tags", "origin", `+refs/heads/${args.branch}:refs/remotes/origin/${args.branch}`], { timeoutMs: NET_TIMEOUT_MS });
    } catch (e) {
      throw new HandoffError(AUTH_RE.test(errText(e)) ? "handoff_auth_failed" : "handoff_fetch_failed", `${p.repo.id}: ${firstLine(errText(e))}`);
    }
    const got = (await gTry(path, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${args.branch}`]))?.trim();
    if (got !== p.want.commit) throw new HandoffError("handoff_commit_mismatch", `${p.repo.id}: ${args.branch} is at ${got?.slice(0, 12) ?? "nothing"}, expected ${p.want.commit.slice(0, 12)}`);

    p.target = p.want.source_branch ?? `oasis/handoff/${ws.id}-${stamp(now)}`;
    if (p.target.startsWith("-") || (await gTry(path, ["check-ref-format", `refs/heads/${p.target}`])) === undefined) {
      throw new HandoffError("handoff_checkout_failed", `${p.repo.id}: ${p.target} is not a branch name`);
    }
    p.head = p.want.kind === "snapshot" ? p.want.base : p.want.commit;
    const have = (await gTry(path, ["rev-parse", "--verify", "-q", `refs/heads/${p.target}`]))?.trim();
    if (!p.head) {
      if (have) throw new HandoffError("handoff_branch_exists", `${p.repo.id}: ${p.target} exists`);
      p.action = "orphan";
    } else if (!have) {
      p.action = "create";
    } else if (have === p.head) {
      p.action = "same";
    } else if ((await gTry(path, ["merge-base", "--is-ancestor", have, p.head])) !== undefined) {
      p.action = "ff";
    } else {
      throw new HandoffError("handoff_branch_exists", `${p.repo.id}: ${p.target} is at another commit`);
    }
    const elsewhere = await otherWorktree(path, p.target);
    if (elsewhere) throw new HandoffError("handoff_checkout_failed", `${p.repo.id}: ${p.target} is checked out in ${elsewhere}`);
    // Git overwrites an ignored file either tree touches, with no way back. Refuse instead.
    const clash = await ignoredClash(path, [p.want.commit, ...(p.head ? [p.head] : [])]);
    if (clash.length > 0) {
      throw new HandoffError("handoff_checkout_failed", `${p.repo.id}: ignored here, in the handover: ${clash.slice(0, 10).join(", ")}${clash.length > 10 ? ` (+${clash.length - 10} more)` : ""}`);
    }
  }

  // Re-check after the fetch, before any repo is changed.
  if (deps.runActive(ws.id)) throw new HandoffError("handoff_run_active", `a run of ${ws.id} is queued or running`);

  // Past here a failure rolls nothing back: the error lists the repos received and the saves made so far, and the
  // carrier stays on origin.
  const saved = new Map<string, { branch: string; stash: string }>();
  const out: HandoffReceivedRepo[] = [];
  try {
    await change(deps, ws, args, now, plans, saved, out);
  } catch (e) {
    const err = e instanceof HandoffError ? e : new HandoffError("handoff_checkout_failed", firstLine(errText(e)));
    const done = [
      ...(out.length > 0 ? [`received: ${out.map((r) => `${r.repo} on ${r.branch}`).join(", ")}`] : []),
      ...(saved.size > 0 ? [`saved: ${[...saved].map(([id, s]) => `${id} as ${s.branch}${s.stash ? ` stash ${s.stash}` : ""}`).join(", ")}`] : []),
    ];
    if (done.length === 0) throw err;
    throw new HandoffError(err.code, `(${done.join("; ")}; carrier kept) ${err.message.slice(err.code.length).replace(/^: /, "")}`);
  }

  // 7. The work is here: take the carrier branch off origin. A failure is not an error.
  let carrierDeleted = true;
  for (const p of plans) {
    const path = p.repo.path;
    try {
      await g(path, ["push", "origin", "--delete", args.branch], { timeoutMs: NET_TIMEOUT_MS });
    } catch {
      carrierDeleted = false;
    }
    await dropTracking(path, args.branch);
  }
  return { received: true, carrier_deleted: carrierDeleted, repos: out };
}

async function change(
  deps: ReceiveDeps, ws: Workspace, args: ReceiveArgs, now: Date, plans: Plan[],
  saved: Map<string, { branch: string; stash: string }>, out: HandoffReceivedRepo[],
): Promise<void> {

  // 2. With `save_local`: a local branch (never pushed) and a stash hold the target's own work. No reset, no clean.
  if (args.save_local) {
    for (const p of plans) {
      if (p.dirty.length === 0) continue;
      const path = p.repo.path;
      const tmp = tempDir(deps.dataDir);
      try {
        const base = (await gTry(path, ["rev-parse", "-q", "--verify", "HEAD"]))?.trim() || undefined;
        const tree = await snapshotTree(path, tmp, base);
        const message = `Oasis saved work on ${deps.machine.name} before a handover\n\nWorkspace: ${ws.id}\nBase: ${base ?? "none"}\n`;
        const commit = await commitTree(path, tmp, tree, base, message, deps.machine.id);
        let name = `oasis/saved/${ws.id}-${stamp(now)}`;
        if ((await gTry(path, ["update-ref", `refs/heads/${name}`, commit, ""])) === undefined) {
          name = `${name}-2`;
          if ((await gTry(path, ["update-ref", `refs/heads/${name}`, commit, ""])) === undefined) {
            throw new HandoffError("handoff_checkout_failed", `${p.repo.id}: ${name} exists`);
          }
        }
        saved.set(p.repo.id, { branch: name, stash: "" });
        try {
          await g(path, ["stash", "push", "--include-untracked", "-m", `oasis: saved as ${name}`], { env: await identityEnv(path, deps.machine.id) });
        } catch (e) {
          throw new HandoffError("handoff_checkout_failed", `${p.repo.id}: ${firstLine(errText(e))}`);
        }
        if ((await statusLines(path)).length > 0) throw new HandoffError("handoff_checkout_failed", `${p.repo.id} is not clean after the save`);
        const stash = (await gTry(path, ["rev-parse", "-q", "--verify", "refs/stash"]))?.trim() ?? "";
        saved.set(p.repo.id, { branch: name, stash });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  // 5 and 6. Put the work on the source's branch name; the snapshot part comes back uncommitted.
  for (const p of plans) {
    const path = p.repo.path;
    await deps.beforeChange?.(p.repo.id);
    const fail = (e: unknown) => new HandoffError("handoff_checkout_failed", `${p.repo.id}: ${firstLine(errText(e))}`);
    const cur = await currentBranch(path);
    if (p.action === "create") {
      try {
        await g(path, ["branch", p.target, p.head!]);
        if (p.target !== args.branch && (await gTry(path, ["rev-parse", "--verify", "-q", `refs/remotes/origin/${p.target}`])) !== undefined) {
          await g(path, ["branch", `--set-upstream-to=origin/${p.target}`, p.target]);
        }
      } catch (e) {
        throw fail(e);
      }
    } else if (p.action === "ff") {
      try {
        if (cur === p.target) await g(path, ["merge", "--ff-only", p.head!]);
        else {
          const old = (await g(path, ["rev-parse", `refs/heads/${p.target}`])).trim();
          await g(path, ["update-ref", `refs/heads/${p.target}`, p.head!, old]);
        }
      } catch (e) {
        throw fail(e);
      }
    }
    try {
      if (p.action === "orphan") await g(path, ["switch", "--orphan", p.target]);
      else if (cur !== p.target) await g(path, ["switch", p.target]);
    } catch (e) {
      throw fail(e);
    }
    if (p.want.kind === "snapshot") {
      try {
        await g(path, ["read-tree", "-u", "--reset", p.want.commit]);
        await g(path, ["reset", "-q"]);
      } catch (e) {
        throw fail(e);
      }
    }
    const s = saved.get(p.repo.id);
    out.push({ repo: p.repo.id, branch: p.target, commit: p.want.commit, ...(s ? { saved_branch: s.branch, ...(s.stash ? { stash: s.stash } : {}) } : {}) });
  }
}

// ---- Status ----

/** Local git only: no fetch, no `gh`. A repo whose folder is not a repo is left out. */
export async function readWorkspaceStatus(ws: Workspace, clock: Clock): Promise<WorkspaceStatus> {
  const repos: RepoLocalStatus[] = [];
  for (const repo of ws.repos) {
    let raw: string;
    try {
      raw = await g(repo.path, ["status", "--porcelain=v2", "--branch", "-uall"]);
    } catch {
      continue;
    }
    let oid: string | undefined;
    let head: string | undefined;
    let upstream: string | undefined;
    let ahead = 0;
    let behind = 0;
    let changed = 0;
    let untracked = 0;
    for (const line of raw.split("\n")) {
      if (line.startsWith("# branch.oid ")) oid = line.slice(13) === "(initial)" ? undefined : line.slice(13);
      else if (line.startsWith("# branch.head ")) head = line.slice(14);
      else if (line.startsWith("# branch.upstream ")) upstream = line.slice(18);
      else if (line.startsWith("# branch.ab ")) {
        const m = /\+(\d+) -(\d+)/.exec(line);
        if (m) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      } else if (line.startsWith("? ")) untracked++;
      else if (/^[12u] /.test(line)) changed++;
    }
    const detached = head === "(detached)";
    repos.push({
      repo: repo.id,
      ...(head && !detached ? { branch: head } : {}),
      detached,
      ...(upstream ? { upstream } : {}),
      ahead, behind, changed, untracked,
      ...(oid ? { head: oid } : {}),
    });
  }
  return { workspace: ws.id, repos, read_at: clock.now().toISOString() };
}
