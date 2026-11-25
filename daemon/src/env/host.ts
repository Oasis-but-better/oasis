// The server's `runHost`: maps an `env.run` to a scope, then to the profile runner.
// A task token carries its scope. A user on a device token names a workspace or stands in a folder of one.

import { resolve, sep } from "node:path";
import type { CommandArgs } from "../contract/index.ts";
import type { ProfileRunner } from "./run.ts";
import type { EnvService } from "./service.ts";
import type { TaskScope } from "./tokens.ts";

const inside = (dir: string, parent: string): boolean => dir === parent || dir.startsWith(parent.endsWith(sep) ? parent : parent + sep);

export function createRunHost(deps: { runner: ProfileRunner; env: EnvService }) {
  return async (
    scope: TaskScope | null,
    args: CommandArgs<"env.run">,
    emit: (chunk: string) => void,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    let s = scope;
    if (!s) {
      const cwd = args.cwd ? resolve(args.cwd) : undefined;
      const ws = deps.env.workspaces().find((w) => (args.workspace ? w.id === args.workspace : cwd !== undefined && [w.folder, ...w.repos.map((r) => r.path)].some((p) => inside(cwd, resolve(p)))));
      if (!ws) throw new Error(args.workspace ? `unknown workspace: ${args.workspace}` : "this folder is not in a workspace; name one with --workspace");
      s = { workspace: ws.id, worktree: cwd ?? ws.folder, kind: "user" };
    }
    const r = await deps.runner.execute(s, { ...(args.profile ? { profile: args.profile } : {}), ...(args.repo ? { repo: args.repo } : {}), ...(args.stop ? { stop: true } : {}), ...(args.setup ? { setup: true } : {}) }, emit, signal);
    return { ...r };
  };
}
