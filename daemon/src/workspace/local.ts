// The CLI side of workspaces (`oasis workspace ...`): find the repos in a folder, check for local work before a delete.

import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { checkUnpushedWork, hasUnpushedWork, isRepo, type UnpushedWork } from "../github/git.ts";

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
