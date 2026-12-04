// Switches the Mac's active gh account for the phone, which has no terminal.

import type { Runner } from "../cli/runner.ts";
import type { GithubLogin } from "./githubLogin.ts";

export interface GithubAuth {
  switchTo(login: string): Promise<void>;
}

export function createGithubAuth(deps: { runner: Runner; github: GithubLogin }): GithubAuth {
  const { runner, github } = deps;
  return {
    async switchTo(login) {
      const r = await runner.run("gh", ["auth", "switch", "--hostname", "github.com", "--user", login], { timeoutMs: 30_000 });
      await github.refreshFresh().catch(() => undefined);
      if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "gh auth switch failed");
    },
  };
}
