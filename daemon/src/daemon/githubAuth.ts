// Adds, switches and removes the Mac's gh accounts for the phone, which has no terminal.
// Login uses GitHub's device flow: `gh auth login --web` prints a one-time code, the owner types it at github.com/login/device.
// Without a TTY gh does not open the browser itself (BROWSER and GH_BROWSER are no-ops) and does not wait for a keypress we cannot give; we write "\n" anyway.

import { spawn } from "node:child_process";
import type { Runner } from "../cli/runner.ts";
import type { GithubLoginFlow } from "../contract/index.ts";
import type { GithubLogin } from "./githubLogin.ts";

export const LOGIN_ACK_TIMEOUT_MS = 20_000;
export const LOGIN_FLOW_TIMEOUT_MS = 15 * 60_000;
export const DEVICE_URL = "https://github.com/login/device";
const CODE_RE = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/;
const URL_RE = /https:\/\/github\.com\/login\/device\S*/;

export interface LoginProcess {
  /** Text from stdout and stderr, as it arrives. */
  onOutput(cb: (text: string) => void): void;
  write(text: string): void;
  kill(): void;
  /** The exit code; null when a signal ended it. */
  readonly exited: Promise<number | null>;
}
export type LoginSpawner = (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => LoginProcess;

export const realLoginSpawner: LoginSpawner = (file, args, env) => {
  const child = spawn(file, [...args], { env, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code));
  });
  child.stdin.on("error", () => {});
  return {
    onOutput(cb) {
      child.stdout.on("data", (d: Buffer) => cb(d.toString()));
      child.stderr.on("data", (d: Buffer) => cb(d.toString()));
    },
    write: (t) => void child.stdin.write(t),
    kill: () => void child.kill("SIGTERM"),
    exited,
  };
};

export interface GithubAuth {
  login(): Promise<{ code: string; url: string }>;
  cancel(): void;
  switchTo(login: string): Promise<void>;
  logout(login: string): Promise<void>;
}

export function createGithubAuth(deps: {
  runner: Runner;
  spawner: LoginSpawner;
  github: GithubLogin;
  emitFlow(flow: GithubLoginFlow): void;
  env?: NodeJS.ProcessEnv;
}): GithubAuth {
  const { runner, spawner, github } = deps;
  let flow: { proc: LoginProcess; pending: Promise<{ code: string; url: string }>; ended: boolean; nack(e: Error): void; result?: { code: string; url: string } } | undefined;

  function start(): Promise<{ code: string; url: string }> {
    const env = { ...(deps.env ?? process.env), BROWSER: "true", GH_BROWSER: "true", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
    const proc = spawner("gh", ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--skip-ssh-key"], env);
    const f: NonNullable<typeof flow> = { proc, ended: false, pending: undefined as never, nack: (e) => nack(e) };
    flow = f;
    let seen = "";
    let ack: (r: { code: string; url: string }) => void = () => {};
    let nack: (e: Error) => void = () => {};
    let ackTimer: ReturnType<typeof setTimeout> | undefined;
    let flowTimer: ReturnType<typeof setTimeout> | undefined;
    f.pending = new Promise((res, rej) => {
      ack = res;
      nack = rej;
    });
    f.pending.catch(() => undefined);

    const end = (state: GithubLoginFlow, kill: boolean) => {
      if (f.ended) return;
      f.ended = true;
      clearTimeout(ackTimer);
      clearTimeout(flowTimer);
      if (kill) proc.kill();
      if (flow === f) flow = undefined;
      deps.emitFlow(state);
    };

    proc.onOutput((text) => {
      if (f.ended || f.result) return;
      seen += text;
      const code = CODE_RE.exec(seen)?.[1];
      if (!code) return;
      f.result = { code, url: URL_RE.exec(seen)?.[0] ?? DEVICE_URL };
      clearTimeout(ackTimer);
      deps.emitFlow({ status: "pending", ...f.result });
      ack(f.result);
    });
    proc.write("\n");
    ackTimer = setTimeout(() => {
      if (f.result) return;
      nack(new Error("gh did not print a login code"));
      end({ status: "failed", error: "gh did not print a login code" }, true);
    }, LOGIN_ACK_TIMEOUT_MS);
    flowTimer = setTimeout(() => end({ status: "failed", error: "login timed out" }, true), LOGIN_FLOW_TIMEOUT_MS);

    void proc.exited.then(async (code) => {
      if (f.ended) return;
      if (code !== 0) {
        const error = `gh auth login exited with code ${code ?? "signal"}`;
        nack(new Error(error));
        end({ status: "failed", error }, false);
        return;
      }
      f.ended = true;
      clearTimeout(ackTimer);
      clearTimeout(flowTimer);
      if (flow === f) flow = undefined;
      await github.refreshFresh().catch(() => undefined);
      const login = github.get();
      deps.emitFlow({ status: "done", ...(login ? { login } : {}) });
    });
    return f.pending;
  }

  async function ghAuth(sub: "switch" | "logout", login: string): Promise<void> {
    const r = await runner.run("gh", ["auth", sub, "--hostname", "github.com", "--user", login], { timeoutMs: 30_000 });
    await github.refreshFresh().catch(() => undefined);
    if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || `gh auth ${sub} failed`);
  }

  return {
    login: () => (flow ? flow.pending : start()),
    cancel() {
      const f = flow;
      if (!f || f.ended) return;
      f.ended = true;
      flow = undefined;
      f.proc.kill();
      f.nack(new Error("login cancelled"));
      deps.emitFlow({ status: "cancelled" });
    },
    switchTo: (login) => ghAuth("switch", login),
    logout: (login) => ghAuth("logout", login),
  };
}
