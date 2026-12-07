// Every external program (git, gh, launchctl, pmset, brew, claude, agy, npm) goes through a Runner,
// so tests inject a fake and never run the real tool.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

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
  /** Binary output: `stdout` comes back as base64 of the raw bytes. */
  binary?: boolean;
  /** Kill the program once stdout passes this many bytes; the result is `code: 1`, stderr "output too large". */
  maxBytes?: number;
}

export interface Runner {
  /** Never rejects. A missing program gives `code: 127, notFound: true`. */
  run(cmd: string, args: readonly string[], opts?: RunOptions): Promise<RunResult>;
}

/** Programs the real runner started that have not exited yet. */
const live = new Set<ChildProcess>();

/** Stop every program the real runner still runs (SIGTERM). The TUI calls it when the owner quits during a job. Returns how many. */
export function stopChildren(): number {
  const n = live.size;
  for (const c of live) c.kill("SIGTERM");
  return n;
}

export const realRunner: Runner = {
  run(cmd, args, opts = {}) {
    return new Promise((resolve) => {
      const child = spawn(cmd, [...args], {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        stdio: opts.inherit ? "inherit" : ["pipe", "pipe", "pipe"],
      });
      live.add(child);
      child.on("exit", () => live.delete(child));
      let stdout = "";
      let stderr = "";
      const chunks: Buffer[] = [];
      let bytes = 0;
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
      child.stdout?.on("data", (d: Buffer) => {
        bytes += d.length;
        if (opts.maxBytes !== undefined && bytes > opts.maxBytes) {
          child.kill("SIGKILL");
          finish({ code: 1, stdout: "", stderr: "output too large" });
          return;
        }
        if (opts.binary) chunks.push(d);
        else stdout += d.toString();
      });
      child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
      child.on("error", (e: NodeJS.ErrnoException) =>
        (live.delete(child), finish({ code: e.code === "ENOENT" ? 127 : 1, stdout, stderr: e.message, notFound: e.code === "ENOENT" })),
      );
      child.on("close", (code) => finish({ code: code ?? 1, stdout: opts.binary ? Buffer.concat(chunks).toString("base64") : stdout, stderr }));
      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.input ?? "");
    });
  },
};

/** Where the native installers put `claude` and `agy`. Launchd jobs and fresh shells often lack it on PATH. */
export const localBinDir = (home: string): string => join(home, ".local", "bin");

/** Run a tool by name; when PATH has none, run `~/.local/bin/<name>` if it exists. */
export async function runTool(runner: Runner, home: string, name: string, args: readonly string[], opts?: RunOptions): Promise<RunResult> {
  const r = await runner.run(name, args, opts);
  if (!r.notFound) return r;
  const local = join(localBinDir(home), name);
  return existsSync(local) ? runner.run(local, args, opts) : r;
}
