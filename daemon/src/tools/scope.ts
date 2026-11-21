// Path scope: every path the lead may read must resolve inside one of the workspace's repos.

import { realpathSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

import type { Repo } from "../contract/index.ts";
import { InputError } from "./util.ts";

function inside(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Resolve `p` (absolute, or relative to `base`) to a real path inside one of `repos`.
 * Symlinks are followed before the check, so a link out of the repo is refused. A `..` that
 * leaves the repo is refused. The path must exist.
 */
export function scopedPath(repos: Repo[], base: string, p: string): string {
  if (p.includes("\0")) throw new InputError("path contains a NUL byte");
  const roots: string[] = [];
  for (const r of repos) {
    try {
      roots.push(realpathSync(r.path));
    } catch {
      // A repo folder that is gone cannot match anything.
    }
  }
  const lex = isAbsolute(p) ? resolve(p) : resolve(base, p);
  let resolved: string;
  try {
    resolved = realpathSync(lex);
  } catch {
    if (!roots.some((r) => inside(r, lex)) && !repos.some((r) => inside(resolve(r.path), lex))) {
      throw new InputError(`path is outside the workspace repos: ${p}`);
    }
    throw new InputError(`not found: ${p}`);
  }
  if (!roots.some((r) => inside(r, resolved))) throw new InputError(`path is outside the workspace repos: ${p}`);
  return resolved;
}
