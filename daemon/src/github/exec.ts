// Process runner behind both `gh` and `git`. Injectable so tests never touch the network.

import { execFile } from "node:child_process";

export interface RunOpts {
  cwd?: string;
  /** Extra variables on top of the daemon's (e.g. `GIT_INDEX_FILE` for a checkpoint). */
  env?: Record<string, string>;
  /** Kill the process after this many milliseconds. */
  timeoutMs?: number;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export type Runner = (args: string[], opts?: RunOpts) => Promise<RunResult>;

export class CommandError extends Error {
  constructor(
    readonly bin: string,
    readonly args: string[],
    readonly code: number | string | null,
    readonly stderr: string,
    readonly stdout = "",
  ) {
    super(`${bin} ${args.slice(0, 3).join(" ")} failed (${code}): ${stderr.trim().slice(0, 300)}`);
  }
}

export function execRunner(bin: string): Runner {
  return (args, opts = {}) =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        args,
        { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024, ...(opts.timeoutMs ? { timeout: opts.timeoutMs } : {}), env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1", ...(opts.env ?? {}) } },
        (err, stdout, stderr) => {
          if (err) {
            const code = (err as NodeJS.ErrnoException & { code?: number | string }).code ?? null;
            reject(new CommandError(bin, args, code, String(stderr || err.message), String(stdout ?? "")));
          } else resolve({ stdout: String(stdout), stderr: String(stderr) });
        },
      );
    });
}
