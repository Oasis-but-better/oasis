// Streaming spawner for agent runs. `cli/runner.ts` buffers a whole run, so it is not used here.
// No shell, stdin is /dev/null, and git and gh never wait for a prompt.
// The agent leads its own process group: `kill` signals the group, so its tools die with it.

/** After the process exits, how long its pipes may stay open (a grandchild holding stdout) before the run ends anyway. */
const DRAIN_MS = 2_000;

import { spawn } from "node:child_process";
import type { Invocation } from "./adapter.ts";

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface AgentProcess {
  readonly pid: number | undefined;
  kill(signal: NodeJS.Signals): void;
  readonly exited: Promise<ProcessExit>;
}

export type Spawner = (inv: Invocation, opts: { cwd: string; onLine: (line: string) => void; onStderrLine: (line: string) => void }) => AgentProcess;

/** Splits a byte stream into lines. The last partial line is delivered on `end`. */
export function lineSplitter(onLine: (line: string) => void): { push(chunk: Buffer | string): void; end(): void } {
  let buf = "";
  return {
    push(chunk) {
      buf += chunk.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (line !== "") onLine(line);
      }
    },
    end() {
      const rest = buf.trim();
      buf = "";
      if (rest !== "") onLine(rest);
    },
  };
}

export const spawnAgent: Spawner = (inv, opts) => {
  const child = spawn(inv.file, inv.args, {
    cwd: opts.cwd,
    env: { ...process.env, ...inv.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const out = lineSplitter(opts.onLine);
  const err = lineSplitter(opts.onStderrLine);
  child.stdout.on("data", (d: Buffer) => out.push(d));
  child.stderr.on("data", (d: Buffer) => err.push(d));
  const exited = new Promise<ProcessExit>((resolve) => {
    let done = false;
    const finish = (r: ProcessExit) => {
      if (done) return;
      done = true;
      out.end();
      err.end();
      resolve(r);
    };
    child.on("error", () => finish({ code: 127, signal: null }));
    // `close` fires after the pipes drain, so no output line is lost.
    child.on("close", (code, signal) => finish({ code, signal }));
    // A grandchild may keep the pipes open long after the agent exits: give them a short drain, then let go.
    child.on("exit", (code, signal) => {
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish({ code, signal });
      }, DRAIN_MS);
    });
  });
  return {
    pid: child.pid,
    kill(signal) {
      try {
        if (child.pid === undefined) throw new Error("no pid");
        process.kill(-child.pid, signal);
      } catch {
        try { child.kill(signal); } catch { /* already gone */ }
      }
    },
    exited,
  };
};
