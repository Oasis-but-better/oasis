// The CLI side of workspaces (`oasis workspace ...`): pick clone or fork, make the folder, find the repos inside,
// check for local work before a delete. Plain folders; the registry is `~/.oasis/config.json`.

import { existsSync, mkdirSync, readdirSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { Runner } from "../cli/runner.ts";
import { checkUnpushedWork, hasUnpushedWork, isRepo, type UnpushedWork } from "../github/git.ts";
import { SLUG_RE } from "./manager.ts";

/** The logins the signed-in user owns: their own and their organizations. Empty when `gh` cannot say. */
export async function ownedLogins(runner: Runner): Promise<string[]> {
  const me = await runner.run("gh", ["api", "user", "--jq", ".login"], { timeoutMs: 30_000 });
  if (me.code !== 0) return [];
  const orgs = await runner.run("gh", ["api", "user/orgs", "--jq", ".[].login"], { timeoutMs: 30_000 });
  const list = [me.stdout.trim(), ...(orgs.code === 0 ? orgs.stdout.split("\n").map((s) => s.trim()) : [])];
  return list.filter(Boolean).map((s) => s.toLowerCase());
}

export type RepoPlan = { slug: string; how: "clone" | "fork" | "create"; private?: boolean };

/** A repo the owner owns is cloned. Any other is forked with `--clone`, so `upstream` is set. */
export function planRepo(slug: string, owned: readonly string[]): RepoPlan {
  if (!SLUG_RE.test(slug)) throw new Error(`repo must be "owner/name": ${slug}`);
  return { slug, how: owned.includes(slug.split("/")[0]!.toLowerCase()) ? "clone" : "fork" };
}

export interface Fetched {
  slug: string;
  how: "clone" | "fork" | "create";
  dir: string;
}

/** Fetch one repo into `folder` through `gh`. Throws with gh's own message on failure. */
export async function fetchRepo(runner: Runner, folder: string, plan: RepoPlan): Promise<Fetched> {
  const name = plan.slug.split("/")[1]!;
  const dir = join(folder, name);
  if (existsSync(dir)) throw new Error(`${dir} already exists`);
  const args =
    plan.how === "clone" ? ["repo", "clone", plan.slug, dir]
    : plan.how === "fork" ? ["repo", "fork", plan.slug, "--clone"]
    : ["repo", "create", plan.slug, plan.private !== false ? "--private" : "--public", "--clone"];
  const r = await runner.run("gh", args, { cwd: folder });
  if (r.code !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} ${plan.slug} failed: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).split("\n").slice(-2).join(" | ")}`);
  return { slug: plan.slug, how: plan.how, dir };
}

/** Create the workspace folder. Fails when it exists. */
export function makeFolder(path: string): void {
  if (existsSync(path)) throw new Error(`folder already exists: ${path}`);
  mkdirSync(path, { recursive: true });
}

/** Remove the folder of a workspace that failed halfway, only when it is empty. Never deletes files. */
export function removeIfEmpty(path: string): void {
  try {
    if (readdirSync(path).length === 0) rmdirSync(path);
  } catch {
    // gone already
  }
}

/** The repos in a folder: itself, or its direct children. */
export function reposIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  if (isRepo(dir)) return [dir];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && isRepo(join(dir, e.name)))
    .map((e) => join(dir, e.name));
}

/** Local work that a delete would lose, per repo. */
export async function localWork(dir: string): Promise<UnpushedWork[]> {
  const out: UnpushedWork[] = [];
  for (const r of reposIn(dir)) out.push(await checkUnpushedWork(r, basename(r)));
  return out.filter(hasUnpushedWork);
}
