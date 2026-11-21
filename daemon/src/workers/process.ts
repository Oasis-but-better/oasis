// The process runner behind every adapter and check. Injectable: tests pass the fake worker CLI
// or a scripted runner. Secrets reach a process only through `env`, never through `args`.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface ProcSpec {
  cmd: string;
  args: string[];
  cwd: string;
  /** Added to the allowlisted daemon environment (`ENV_ALLOWLIST`). The only way to hand a process a secret. */
  env?: Record<string, string>;
  /** "ignore" closes stdin at once (Codex waits forever otherwise). Default "ignore". */
  stdin?: "ignore" | "pipe";
  /** Wait this long after SIGTERM before SIGKILL on the process group. Default 5 s. */
  killGraceMs?: number;
}

export interface ProcExit {
  code: number | null;
  signal: string | null;
}

export interface Proc {
  /** stdout, one line at a time, without the newline. Ends when the process closes stdout. */
  lines: AsyncIterable<string>;
  /** stderr so far (last 16 KB). */
  stderr(): string;
  /** Needs `stdin: "pipe"`. */
  write(line: string): void;
  kill(): void;
  exited: Promise<ProcExit>;
}

export type ProcessRunner = (spec: ProcSpec) => Proc;

/** The only daemon variables a child inherits. Everything else comes through `spec.env`. */
export const ENV_ALLOWLIST = ["PATH", "HOME", "USER", "LANG", "TMPDIR", "SHELL", "TERM"] as const;

export function buildEnv(extra?: Record<string, string>, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) {
    const v = source[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...extra };
}

/** Grace between SIGTERM and SIGKILL for a process group. */
export const KILL_GRACE_MS = 5000;

const live = new Set<number>();
let exitHook = false;

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    /* already gone */
  }
}

/** On daemon exit, no worker or grandchild stays behind. */
function installExitHook(): void {
  if (exitHook) return;
  exitHook = true;
  process.on("exit", () => {
    for (const pid of live) killGroup(pid, "SIGKILL");
  });
}

export const spawnRunner: ProcessRunner = (spec) => {
  const child = spawn(spec.cmd, spec.args, {
    cwd: spec.cwd,
    env: buildEnv(spec.env),
    stdio: [spec.stdin === "pipe" ? "pipe" : "ignore", "pipe", "pipe"],
    detached: true,
  });
  const pid = child.pid;
  if (pid !== undefined) {
    live.add(pid);
    installExitHook();
  }
  let err = "";
  child.stderr?.on("data", (d: Buffer) => {
    err = (err + d.toString()).slice(-16_000);
  });
  const exited = new Promise<ProcExit>((resolve) => {
    child.on("error", (e) => {
      err += String(e);
      resolve({ code: 127, signal: null });
    });
    child.on("close", (code, signal) => {
      if (pid !== undefined) {
        live.delete(pid);
        killGroup(pid, "SIGKILL"); // a crash must not leave grandchildren
      }
      resolve({ code, signal });
    });
  });
  child.stdin?.on("error", () => undefined);
  return {
    lines: createInterface({ input: child.stdout as NodeJS.ReadableStream, crlfDelay: Infinity }),
    stderr: () => err,
    write: (line) => void child.stdin?.write(line.endsWith("\n") ? line : line + "\n"),
    kill: () => {
      if (pid === undefined) return;
      killGroup(pid, "SIGTERM");
      const t = setTimeout(() => killGroup(pid, "SIGKILL"), spec.killGraceMs ?? KILL_GRACE_MS);
      t.unref();
      void exited.then(() => clearTimeout(t));
    },
    exited,
  };
};

/** Run to the end and return the combined output. For checks and the one-off "Allow once" command. */
export async function runToEnd(
  run: ProcessRunner,
  spec: ProcSpec,
  maxChars = 200_000,
): Promise<{ code: number | null; output: string }> {
  const p = run(spec);
  let out = "";
  for await (const line of p.lines) if (out.length < maxChars) out += line + "\n";
  const exit = await p.exited;
  return { code: exit.code, output: (out + p.stderr()).slice(0, maxChars) };
}
