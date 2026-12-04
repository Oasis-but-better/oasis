import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { fixedClock } from "../core/clock.ts";
import { parseCommandFrame } from "../contract/index.ts";
import type { GithubAccount, GithubLoginFlow } from "../contract/index.ts";
import { createGithubAuth, DEVICE_URL, LOGIN_ACK_TIMEOUT_MS, LOGIN_FLOW_TIMEOUT_MS, type LoginProcess } from "./githubAuth.ts";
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

function fakeProc() {
  let out: (t: string) => void = () => {};
  let exit: (c: number | null) => void = () => {};
  const writes: string[] = [];
  let killed = 0;
  const proc: LoginProcess = {
    onOutput: (cb) => { out = cb; },
    write: (t) => void writes.push(t),
    kill: () => { killed++; },
    exited: new Promise((r) => { exit = r; }),
  };
  return { proc, say: (t: string) => out(t), exit: (c: number | null) => exit(c), writes, killed: () => killed };
}

describe("github auth", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(rows = [row("octo", true)]) {
    const gh = fakeGh(rows);
    const github = createGithubLogin(gh.runner, fixedClock());
    const flows: GithubLoginFlow[] = [];
    const procs: ReturnType<typeof fakeProc>[] = [];
    const spawns: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
    const auth = createGithubAuth({
      runner: gh.runner,
      github,
      emitFlow: (f) => flows.push(f),
      env: { PATH: "/bin" },
      spawner: (file, args, env) => {
        const p = fakeProc();
        procs.push(p);
        spawns.push({ file, args, env });
        return p.proc;
      },
    });
    return { gh, github, auth, flows, procs, spawns };
  }
  const CODE_OUT = "! First copy your one-time code: AB12-CD34\nOpen this URL to continue in your web browser: https://github.com/login/device\n";

  it("spawns gh without a browser, answers the Enter prompt, and acks code and url", async () => {
    const t = setup();
    const p = t.auth.login();
    t.procs[0]!.say("! First copy your one-time code: AB12-");
    t.procs[0]!.say(CODE_OUT.slice(38));
    expect(await p).toEqual({ code: "AB12-CD34", url: DEVICE_URL });
    expect(t.spawns[0]).toMatchObject({
      file: "gh",
      args: ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--skip-ssh-key"],
      env: { BROWSER: "true", GH_BROWSER: "true", PATH: "/bin" },
    });
    expect(t.procs[0]!.writes).toEqual(["\n"]);
    expect(t.flows).toEqual([{ status: "pending", code: "AB12-CD34", url: DEVICE_URL }]);
  });

  it("returns the same code to a second login while pending", async () => {
    const t = setup();
    const a = t.auth.login();
    t.procs[0]!.say(CODE_OUT);
    const b = t.auth.login();
    expect(await b).toEqual(await a);
    expect(t.procs).toHaveLength(1);
  });

  it("finishes done on exit 0, after refreshing the accounts", async () => {
    const t = setup([row("old", true)]);
    const p = t.auth.login();
    t.procs[0]!.say(CODE_OUT);
    await p;
    t.gh.set([row("old", false), row("new", true)]);
    t.procs[0]!.exit(0);
    await vi.waitFor(() => expect(t.flows.at(-1)).toEqual({ status: "done", login: "new" }));
    expect(t.github.accounts()).toEqual([{ login: "old", active: false }, { login: "new", active: true }]);
    // The flow is over: a new login starts a new process.
    void t.auth.login();
    expect(t.procs).toHaveLength(2);
  });

  it("fails on a non-zero exit", async () => {
    const t = setup();
    const p = t.auth.login();
    t.procs[0]!.say(CODE_OUT);
    await p;
    t.procs[0]!.exit(1);
    await vi.waitFor(() => expect(t.flows.at(-1)).toEqual({ status: "failed", error: "gh auth login exited with code 1" }));
  });

  it("errors the ack when no code shows in 20 s, and kills gh", async () => {
    const t = setup();
    const p = t.auth.login();
    const caught = p.catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(LOGIN_ACK_TIMEOUT_MS);
    expect(await caught).toBe("gh did not print a login code");
    expect(t.procs[0]!.killed()).toBe(1);
    expect(t.flows.at(-1)).toMatchObject({ status: "failed" });
  });

  it("fails and kills after 15 minutes", async () => {
    const t = setup();
    const p = t.auth.login();
    t.procs[0]!.say(CODE_OUT);
    await p;
    await vi.advanceTimersByTimeAsync(LOGIN_FLOW_TIMEOUT_MS);
    expect(t.flows.at(-1)).toEqual({ status: "failed", error: "login timed out" });
    expect(t.procs[0]!.killed()).toBe(1);
  });

  it("cancel kills a pending flow and says cancelled; a late exit changes nothing", async () => {
    const t = setup();
    const p = t.auth.login();
    t.procs[0]!.say(CODE_OUT);
    await p;
    t.auth.cancel();
    expect(t.procs[0]!.killed()).toBe(1);
    t.procs[0]!.exit(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.flows.map((f) => f.status)).toEqual(["pending", "cancelled"]);
    t.auth.cancel();
    expect(t.flows).toHaveLength(2);
  });

  it("switch and logout run gh with an argument array and refresh", async () => {
    const t = setup([row("a", true), row("b", false)]);
    await t.auth.switchTo("b");
    await t.auth.logout("a");
    expect(t.gh.calls).toContainEqual(["auth", "switch", "--hostname", "github.com", "--user", "b"]);
    expect(t.gh.calls).toContainEqual(["auth", "logout", "--hostname", "github.com", "--user", "a"]);
    expect(t.gh.calls.filter((c) => c[0] === "api")).toHaveLength(2);
  });

  it("surfaces the gh error when switch fails", async () => {
    const runner: Runner = { async run() { return { code: 1, stdout: "", stderr: "line\nno such account\n" }; } };
    const auth = createGithubAuth({ runner, github: createGithubLogin(runner, fixedClock()), emitFlow: () => {}, spawner: () => fakeProc().proc });
    await expect(auth.switchTo("ghost")).rejects.toThrow("no such account");
  });
});

describe("github command guards", () => {
  const ok = (cmd: string, args: unknown) => parseCommandFrame({ type: "command", id: "1", cmd, args }).ok;
  it("accepts real logins", () => {
    for (const l of ["octocat", "a", "Oasis-but-better", "user_name", "x1-2y"]) {
      expect(ok("github.switch", { login: l })).toBe(true);
      expect(ok("github.logout", { login: l })).toBe(true);
    }
    expect(ok("github.login", {})).toBe(true);
    expect(ok("github.login_cancel", {})).toBe(true);
  });
  it("rejects bad logins", () => {
    for (const l of ["", "-lead", "trail-", "a--b", "has space", "a;rm -rf", "$(x)", "a/b", "--user", "x".repeat(40), "é"]) {
      expect(ok("github.switch", { login: l }), l).toBe(false);
      expect(ok("github.logout", { login: l }), l).toBe(false);
    }
    expect(ok("github.switch", {})).toBe(false);
    expect(ok("github.logout", { login: 5 })).toBe(false);
  });
});
