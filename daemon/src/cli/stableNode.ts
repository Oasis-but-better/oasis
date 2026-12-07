// A node path that survives `brew upgrade node`: Homebrew's versioned Cellar dir vanishes on upgrade,
// but `<prefix>/opt/node/bin/node` and `<prefix>/bin/node` follow the new version.

import { existsSync } from "node:fs";

const CELLAR = /^(.*)\/Cellar\/(node(?:@\d+)?)\/[^/]+\/bin\/node$/;

/** `execPath` itself, unless it sits in a Homebrew Cellar and a stable link exists. */
export function stableNodePath(execPath: string, exists: (p: string) => boolean = existsSync): string {
  const m = CELLAR.exec(execPath);
  if (!m) return execPath;
  const [, prefix, formula] = m;
  return [`${prefix}/opt/${formula}/bin/node`, `${prefix}/bin/node`].find(exists) ?? execPath;
}

/** True for a path that pins a Cellar version. */
export const isCellarPinned = (p: string): boolean => CELLAR.test(p);
