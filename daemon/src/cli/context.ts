import type { CommandArgs, CommandName } from "../contract/index.ts";
import type { Clock } from "../core/interfaces.ts";
import type { Paths } from "./paths.ts";
import type { Runner } from "./runner.ts";

/** Terminal in and out, injectable. */
export interface Io {
  say(line?: string): void;
  /** Raw output, no newline added (streamed `oasis run` output). */
  write?(text: string): void;
  ask(question: string): Promise<string>;
  /** Input that is not echoed. Never printed back. */
  askSecret(question: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
}

/** A connection to the local daemon, for the commands that talk to it (`oasis env`, `oasis run`). */
export interface DaemonLink {
  command<C extends CommandName>(
    cmd: C,
    args: CommandArgs<C>,
    onRun?: (chunk: string) => void,
  ): Promise<{ ok: boolean; error?: string; result?: Record<string, unknown> }>;
  close(): void;
}

export interface CliContext {
  paths: Paths;
  runner: Runner;
  io: Io;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  uid: number;
  /** The node binary that runs the daemon. */
  nodePath: string;
  /** This install's own `main.js`; the fallback when no two-slot `current` exists. */
  entry: string;
  version: string;
  sleep: (ms: number) => Promise<void>;
  /** Start a detached process that outlives the CLI; its output goes to `logFile`. Returns the pid. */
  /** The terminal UI (`oasis` with no arguments, `oasis setup`). Set only on a real terminal; resolves with the exit code. */
  tui?: (screen?: "setup") => Promise<number>;
  /** Connect to the local daemon: as the user's terminal, or with a task token (`OASIS_TASK_TOKEN`, no snapshot). */
  link?: (taskToken?: string) => Promise<DaemonLink>;
  /** All of stdin, for `oasis env set --stdin`. */
  readStdin?: () => Promise<string>;
  /** The caller's folder; `oasis run` sends it so the daemon finds the workspace. Default `process.cwd()`. */
  cwd?: string;
  spawnDetached: (cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv) => number;
}
