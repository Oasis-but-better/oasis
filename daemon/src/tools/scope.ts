// Path scope: every path the lead may read must resolve inside one of the workspace's repos, or inside the Oasis
// shared skills home (`~/.agents/skills`, daemon/playbooks.md), which every agent may read.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { skillsHome } from "../skills/skills.ts";
import { isAbsolute, join, resolve, sep } from "node:path";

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
  const skills = skillsHome();
  for (const r of [...repos, { path: skills }]) {
    try {
      roots.push(realpathSync(r.path));
    } catch {
      // A repo folder that is gone cannot match anything.
    }
  }
  // `~/` as a shell would expand it, so `cat ~/.agents/skills/lead/SKILL.md` is checked where it really reads.
  if (p === "~/.agents/skills" || p.startsWith("~/.agents/skills/")) p = join(skillsHome(), p.slice("~/.agents/skills".length));
  else if (p === "~" || p.startsWith("~/")) p = join(process.env.OASIS_USER_HOME ?? homedir(), p.slice(2));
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
