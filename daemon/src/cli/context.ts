import type { Clock } from "../core/interfaces.ts";
import type { Paths } from "./paths.ts";
import type { Runner } from "./runner.ts";

/** Terminal in and out, injectable. */
export interface Io {
  say(line?: string): void;
  ask(question: string): Promise<string>;
  /** Input that is not echoed. Never printed back. */
  askSecret(question: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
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
  spawnDetached: (cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv) => number;
}
