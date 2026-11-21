// The process runner behind every adapter and check. Injectable: tests pass the fake worker CLI
// or a scripted runner. Secrets reach a process only through `env`, never through `args`.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export interface ProcSpec {
  cmd: string;
  args: string[];
  cwd: string;
  /** Added to the daemon's own environment. The only way to hand a process a secret. */
  env?: Record<string, string>;
  /** "ignore" closes stdin at once (Codex waits forever otherwise). Default "ignore". */
  stdin?: "ignore" | "pipe";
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

export const spawnRunner: ProcessRunner = (spec) => {
  const child = spawn(spec.cmd, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: [spec.stdin === "pipe" ? "pipe" : "ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr?.on("data", (d: Buffer) => {
    err = (err + d.toString()).slice(-16_000);
  });
  const exited = new Promise<ProcExit>((resolve) => {
    child.on("error", (e) => {
      err += String(e);
      resolve({ code: 127, signal: null });
    });
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  child.stdin?.on("error", () => undefined);
  return {
    lines: createInterface({ input: child.stdout as NodeJS.ReadableStream, crlfDelay: Infinity }),
    stderr: () => err,
    write: (line) => void child.stdin?.write(line.endsWith("\n") ? line : line + "\n"),
    kill: () => void child.kill("SIGTERM"),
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
