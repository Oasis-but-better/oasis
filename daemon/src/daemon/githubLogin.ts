// The signed-in GitHub user, from `gh api user --jq .login`. Cached for an hour; absent when gh is missing or signed out.

import type { Runner } from "../cli/runner.ts";
import type { Clock } from "../core/index.ts";

export const LOGIN_TTL_MS = 60 * 60 * 1000;

export interface GithubLogin {
  /** The cached login. Starts a refresh in the background when the cache is older than an hour. */
  get(): string | undefined;
  refresh(): Promise<void>;
}

/** `onChange` runs when the login read differs from the last one, so clients that connected before the first read learn it. */
export function createGithubLogin(runner: Runner, clock: Clock, onChange?: (login: string | undefined) => void): GithubLogin {
  let login: string | undefined;
  let at: number | undefined;
  let busy: Promise<void> | undefined;
  const refresh = (): Promise<void> =>
    (busy ??= runner.run("gh", ["api", "user", "--jq", ".login"], { timeoutMs: 15_000 })
      .then((r) => {
        const v = r.stdout.trim();
        const next = r.code === 0 && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(v) ? v : undefined;
        const changed = next !== login || at === undefined;
        login = next;
        at = clock.now().getTime();
        if (changed) onChange?.(login);
      }, () => undefined)
      .finally(() => {
        busy = undefined;
      }));
  return {
    get() {
      if (at === undefined || clock.now().getTime() - at >= LOGIN_TTL_MS) void refresh();
      return login;
    },
    refresh,
  };
}
