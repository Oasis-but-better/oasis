// The signed-in GitHub user, from `gh api user --jq .login`, and the Mac's gh accounts, from `gh auth status --json hosts`.
// Cached for an hour; absent when gh is missing or signed out.

import type { Runner } from "../cli/runner.ts";
import type { Clock } from "../core/index.ts";
import type { GithubAccount } from "../contract/index.ts";

export const LOGIN_TTL_MS = 60 * 60 * 1000;

export interface GithubLogin {
  /** The cached login. Starts a refresh in the background when the cache is older than an hour. */
  get(): string | undefined;
  /** The cached accounts. Absent until the first read, and when gh is missing. */
  accounts(): GithubAccount[] | undefined;
  /** Joins a read already running. */
  refresh(): Promise<void>;
  /** Waits for a read already running, then reads again. For after gh changed the accounts. */
  refreshFresh(): Promise<void>;
}

const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** `gh auth status --json hosts`: `{ hosts: { "github.com": [{ login, active, state, ... }] } }`. */
export function parseAccountsJson(text: string): GithubAccount[] | undefined {
  try {
    const rows = (JSON.parse(text) as { hosts?: Record<string, unknown> }).hosts?.["github.com"];
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((r: { login?: unknown; active?: unknown }) =>
      typeof r?.login === "string" && LOGIN_RE.test(r.login) ? [{ login: r.login, active: r.active === true }] : []);
  } catch {
    return undefined;
  }
}

/** Text form of `gh auth status`, for a gh without `--json`: "Logged in to github.com account <login>" then "Active account: true|false". */
export function parseAccountsText(text: string): GithubAccount[] {
  const out: GithubAccount[] = [];
  for (const line of text.split("\n")) {
    const m = /Logged in to github\.com account (\S+)/.exec(line);
    if (m && LOGIN_RE.test(m[1]!)) out.push({ login: m[1]!, active: false });
    const a = /Active account:\s*(true|false)/.exec(line);
    if (a && out.length) out[out.length - 1]!.active = a[1] === "true";
  }
  return out;
}

/** `onChange` runs when the login read differs from the last one, so clients that connected before the first read learn it. `onAccounts` does the same for the account list. */
export function createGithubLogin(
  runner: Runner,
  clock: Clock,
  onChange?: (login: string | undefined) => void,
  onAccounts?: (accounts: GithubAccount[]) => void,
): GithubLogin {
  let login: string | undefined;
  let accounts: GithubAccount[] | undefined;
  let at: number | undefined;
  let busy: Promise<void> | undefined;

  async function readAccounts(): Promise<GithubAccount[] | undefined> {
    const j = await runner.run("gh", ["auth", "status", "--hostname", "github.com", "--json", "hosts"], { timeoutMs: 15_000 });
    if (j.notFound) return undefined;
    if (j.code === 0 || j.stdout.trim().startsWith("{")) return parseAccountsJson(j.stdout) ?? [];
    // A gh older than --json, or one signed out: the text form says which.
    const t = await runner.run("gh", ["auth", "status", "--hostname", "github.com"], { timeoutMs: 15_000 });
    return t.notFound ? undefined : parseAccountsText(t.stdout + "\n" + t.stderr);
  }

  const read = async (): Promise<void> => {
    const [r, accts] = await Promise.all([
      runner.run("gh", ["api", "user", "--jq", ".login"], { timeoutMs: 15_000 }),
      readAccounts(),
    ]);
    const v = r.stdout.trim();
    const next = r.code === 0 && LOGIN_RE.test(v) ? v : undefined;
    const changed = next !== login || at === undefined;
    login = next;
    at = clock.now().getTime();
    const accountsChanged = JSON.stringify(accts) !== JSON.stringify(accounts);
    accounts = accts;
    if (changed) onChange?.(login);
    if (accountsChanged && accts) onAccounts?.(accts);
  };
  const refresh = (): Promise<void> =>
    (busy ??= read()
      .catch(() => undefined)
      .finally(() => {
        busy = undefined;
      }));
  return {
    get() {
      if (at === undefined || clock.now().getTime() - at >= LOGIN_TTL_MS) void refresh();
      return login;
    },
    accounts: () => accounts,
    refresh,
    refreshFresh: async () => {
      if (busy) await busy;
      return refresh();
    },
  };
}
