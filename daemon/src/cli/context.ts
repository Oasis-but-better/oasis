import type { Clock } from "../core/index.ts";
import type { Paths } from "./paths.ts";
import type { Runner } from "./runner.ts";

/** Terminal in and out, injectable. */
export interface Io {
  say(line?: string): void;
  ask(question: string): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  /** A value that must not show or be kept: no echo, never in the output. */
  secret?(question: string): Promise<string>;
}

export interface CliContext {
  paths: Paths;
  runner: Runner;
  io: Io;
  env: NodeJS.ProcessEnv;
  clock: Clock;
  uid: number;
  hostname: string;
  /** The node binary that runs `oasis`. */
  nodePath: string;
  /** This install's own `main.js`; the fallback when no two-slot `current` exists. */
  entry: string;
  version: string;
  sleep: (ms: number) => Promise<void>;
  /** Start a detached process that outlives the CLI; its output goes to `logFile`. Returns the pid. */
  spawnDetached: (cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv) => number;
}
