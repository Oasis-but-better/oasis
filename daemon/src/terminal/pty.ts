// The PTY behind a terminal session. node-pty is native, so it loads on first use: a missing or broken build
// disables the terminal and nothing else.

import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

export interface Pty {
  readonly pid: number;
  onData(fn: (chunk: Buffer) => void): void;
  onExit(fn: (code: number) => void): void;
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal: "SIGHUP" | "SIGKILL"): void;
}

export interface PtySpec {
  cwd: string;
  cols: number;
  rows: number;
}

/** Rejects when node-pty cannot load or the shell cannot start. */
export type PtySpawner = (spec: PtySpec) => Promise<Pty>;

const PASS = ["PATH", "TMPDIR", "SSH_AUTH_SOCK", "LANG", "LC_ALL", "LC_CTYPE", "__CF_USER_TEXT_ENCODING"] as const;

/** A login shell's usual environment. The daemon's own variables stay out of it. */
export function shellEnv(from: NodeJS.ProcessEnv, user: { username: string; homedir: string; shell: string }): Record<string, string> {
  const env: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };
  for (const k of PASS) {
    const v = from[k];
    if (v) env[k] = v;
  }
  return {
    ...env,
    HOME: user.homedir,
    USER: user.username,
    LOGNAME: user.username,
    SHELL: user.shell,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "Oasis",
  };
}

/** The node-pty tarball ships `spawn-helper` without its execute bit, and npm does not set it. */
function makeHelperExecutable(root: string): void {
  for (const dir of ["build/Release", `prebuilds/${process.platform}-${process.arch}`]) {
    const helper = join(root, dir, "spawn-helper");
    if (!existsSync(helper)) continue;
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, 0o755);
    }
  }
}

type NodePty = typeof import("node-pty");
let loaded: Promise<NodePty> | undefined;

async function loadNodePty(): Promise<NodePty> {
  makeHelperExecutable(dirname(createRequire(import.meta.url).resolve("node-pty/package.json")));
  const m = (await import("node-pty")) as NodePty & { default?: NodePty };
  return m.default ?? m;
}

/** The user's login shell on a real PTY. `shell` overrides it in tests. */
export function nodePtySpawner(shell?: { file: string; args: string[] }): PtySpawner {
  return async ({ cwd, cols, rows }) => {
    loaded ??= loadNodePty().catch((e: unknown) => {
      loaded = undefined;
      throw e;
    });
    const { spawn } = await loaded;
    const u = userInfo();
    const file = shell?.file ?? (u.shell || "/bin/zsh");
    const p = spawn(file, shell?.args ?? ["-l"], {
      name: "xterm-256color",
      cwd,
      cols,
      rows,
      encoding: null,
      env: shellEnv(process.env, { username: u.username, homedir: u.homedir, shell: file }),
    });
    return {
      pid: p.pid,
      // `encoding: null` gives Buffers, though the typings say string.
      onData: (fn) => void p.onData((d) => fn(d as unknown as Buffer)),
      onExit: (fn) => void p.onExit((e) => fn(e.exitCode)),
      write: (d) => p.write(d),
      resize: (c, r) => p.resize(c, r),
      pause: () => p.pause(),
      resume: () => p.resume(),
      kill: (s) => p.kill(s),
    };
  };
}
