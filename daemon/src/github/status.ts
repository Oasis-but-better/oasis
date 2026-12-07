// `workspace.status`: one local git summary per repo of a workspace.

import type { RepoLocalStatus, Workspace, WorkspaceStatus } from "../contract/index.ts";
import type { Clock } from "../core/index.ts";
import { git } from "./git.ts";

export async function readWorkspaceStatus(ws: Workspace, clock: Clock): Promise<WorkspaceStatus> {
  const repos: RepoLocalStatus[] = [];
  for (const repo of ws.repos) {
    let raw: string;
    try {
      raw = await git(repo.path, "status", "--porcelain=v2", "--branch", "-uall");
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
