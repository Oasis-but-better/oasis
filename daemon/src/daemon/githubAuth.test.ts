import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { fixedClock } from "../core/clock.ts";
import { parseCommandFrame } from "../contract/index.ts";
import type { GithubAccount } from "../contract/index.ts";
import { createGithubAuth } from "./githubAuth.ts";
import { createGithubLogin, parseAccountsJson, parseAccountsText } from "./githubLogin.ts";

const row = (login: string, active: boolean) => ({ state: "success", active, host: "github.com", login, scopes: "repo", gitProtocol: "https" });
const statusJson = (...rows: ReturnType<typeof row>[]) => JSON.stringify({ hosts: rows.length ? { "github.com": rows } : {} });

/** A fake gh: answers `api user` and `auth status`, records every call, and lets a test change the accounts. */
function fakeGh(initial: ReturnType<typeof row>[]) {
  const calls: (readonly string[])[] = [];
  let rows = initial;
  const runner: Runner = {
    async run(_c, args): Promise<RunResult> {
      calls.push(args);
      if (args[0] === "api") {
        const a = rows.find((r) => r.active);
        return a ? { code: 0, stdout: a.login + "\n", stderr: "" } : { code: 1, stdout: "", stderr: "not logged in" };
      }
      if (args[0] === "auth" && args[1] === "status") return { code: 0, stdout: statusJson(...rows), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  return { runner, calls, set: (r: ReturnType<typeof row>[]) => { rows = r; } };
}

describe("account parsing", () => {
  it("reads one, many and no accounts from gh --json", () => {
    expect(parseAccountsJson(statusJson(row("octo", true)))).toEqual([{ login: "octo", active: true }]);
    expect(parseAccountsJson(statusJson(row("a", false), row("b-c", true)))).toEqual([{ login: "a", active: false }, { login: "b-c", active: true }]);
    expect(parseAccountsJson(statusJson())).toEqual([]);
    expect(parseAccountsJson("nonsense")).toBeUndefined();
  });
  it("reads the text form of older gh", () => {
    const text = [
      "github.com",
      "  ✓ Logged in to github.com account one (keyring)",
      "  - Active account: false",
      "  - Git operations protocol: https",
      "  ✓ Logged in to github.com account two (keyring)",
      "  - Active account: true",
    ].join("\n");
    expect(parseAccountsText(text)).toEqual([{ login: "one", active: false }, { login: "two", active: true }]);
    expect(parseAccountsText("You are not logged into any GitHub hosts.")).toEqual([]);
  });
});

describe("github accounts watcher", () => {
  it("emits accounts when they change and only then", async () => {
    const gh = fakeGh([row("octo", true)]);
    const seen: GithubAccount[][] = [];
    const logins: (string | undefined)[] = [];
    const g = createGithubLogin(gh.runner, fixedClock(), (l) => logins.push(l), (a) => seen.push(a));
    await g.refresh();
    expect(g.accounts()).toEqual([{ login: "octo", active: true }]);
    await g.refreshFresh();
    expect(seen).toHaveLength(1);
    gh.set([row("octo", false), row("two", true)]);
    await g.refreshFresh();
    expect(seen[1]).toEqual([{ login: "octo", active: false }, { login: "two", active: true }]);
    expect(logins).toEqual(["octo", "two"]);
    gh.set([]);
    await g.refreshFresh();
    expect(g.accounts()).toEqual([]);
    expect(g.get()).toBeUndefined();
  });
  it("leaves accounts absent when gh is missing", async () => {
    const g = createGithubLogin({ async run() { return { code: 127, stdout: "", stderr: "", notFound: true }; } }, fixedClock());
    await g.refresh();
    expect(g.accounts()).toBeUndefined();
  });
});

describe("github auth", () => {
  it("switch runs gh with an argument array and refreshes", async () => {
    const gh = fakeGh([row("a", true), row("b", false)]);
    const auth = createGithubAuth({ runner: gh.runner, github: createGithubLogin(gh.runner, fixedClock()) });
    await auth.switchTo("b");
    expect(gh.calls).toContainEqual(["auth", "switch", "--hostname", "github.com", "--user", "b"]);
    expect(gh.calls.filter((c) => c[0] === "api")).toHaveLength(1);
  });

  it("surfaces the gh error when switch fails", async () => {
    const runner: Runner = { async run() { return { code: 1, stdout: "", stderr: "line\nno such account\n" }; } };
    const auth = createGithubAuth({ runner, github: createGithubLogin(runner, fixedClock()) });
    await expect(auth.switchTo("ghost")).rejects.toThrow("no such account");
  });
});

describe("github command guards", () => {
  const ok = (cmd: string, args: unknown) => parseCommandFrame({ type: "command", id: "1", cmd, args }).ok;
  it("accepts real logins", () => {
    for (const l of ["octocat", "a", "Oasis-but-better", "user_name", "x1-2y"]) {
      expect(ok("github.switch", { login: l })).toBe(true);
    }
  });
  it("rejects bad logins", () => {
    for (const l of ["", "-lead", "trail-", "a--b", "has space", "a;rm -rf", "$(x)", "a/b", "--user", "x".repeat(40), "é"]) {
      expect(ok("github.switch", { login: l }), l).toBe(false);
    }
    expect(ok("github.switch", {})).toBe(false);
  });
});
