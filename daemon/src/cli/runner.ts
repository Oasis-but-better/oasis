// Every external program (git, gh, launchctl, pmset, brew, claude, agy, npm) goes through a Runner,
// so tests inject a fake and never run the real tool.

import { spawn } from "node:child_process";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The program does not exist. */
  notFound?: boolean;
}

export interface RunOptions {
  cwd?: string;
  /** Written to stdin, then stdin closes. */
  input?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Give the program the terminal (sign-in flows). Output is not captured. */
  inherit?: boolean;
}

export interface Runner {
  /** Never rejects. A missing program gives `code: 127, notFound: true`. */
  run(cmd: string, args: readonly string[], opts?: RunOptions): Promise<RunResult>;
}

export const realRunner: Runner = {
  run(cmd, args, opts = {}) {
    return new Promise((resolve) => {
      const child = spawn(cmd, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let done = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish({ code: 124, stdout, stderr: stderr + "timeout" });
      }, opts.timeoutMs ?? 10 * 60_000);
      function finish(r: RunResult) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      }
      child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
      child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (e: NodeJS.ErrnoException) =>
        finish({ code: e.code === "ENOENT" ? 127 : 1, stdout, stderr: e.message, notFound: e.code === "ENOENT" }),
      );
      child.on("close", (code) => finish({ code: code ?? 1, stdout, stderr }));
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input ?? "");
    });
  },
};
