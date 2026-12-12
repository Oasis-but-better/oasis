// What the screens need from outside: the CLI context, the job runner, a way to run a program in the plain terminal
// (sudo, sign-in), and exit. Tests build one with a fake runner and a temp home.

import { createContext, useContext, useSyncExternalStore } from "react";
import type { CliContext, Io } from "../cli/context.ts";
import { runCli } from "../cli/main.ts";
import type { Runner } from "../cli/runner.ts";
import { createJobs, type JobState, type Jobs } from "./jobs.ts";

export interface Suspended {
  ok: boolean;
  message: string;
}

export interface Services {
  ctx: CliContext;
  jobs: Jobs;
  /** The screen on view (its name); jobs record it as their source. */
  screen: { current: string };
  /** Run a program in the plain terminal: the TUI steps aside and comes back after it exits. */
  suspend(cmd: string, args: readonly string[], opts?: { cwd?: string }): Promise<Suspended>;
  exit(): void;
}

/** The context a job runs with: its Io, and a runner that hands the terminal over for programs that need it. */
export function jobContext(svc: Pick<Services, "ctx" | "suspend">, io: Io): CliContext {
  const base = svc.ctx.runner;
  const runner: Runner = {
    async run(cmd, args, opts = {}) {
      if (!opts.inherit) return base.run(cmd, args, opts);
      const r = await svc.suspend(cmd, args, opts.cwd ? { cwd: opts.cwd } : undefined);
      return { code: r.ok ? 0 : 1, stdout: "", stderr: r.ok ? "" : r.message };
    },
  };
  return { ...svc.ctx, io, runner };
}

/** Run `oasis <argv>` as a job: the same code the one-off command runs. */
export function runCommand(svc: Services, title: string, argv: readonly string[]): Promise<boolean> {
  return svc.jobs.run(title, (io) => runCli(argv, jobContext(svc, io)), svc.screen.current);
}

/** Run any CLI function as a job. */
export function runJob(svc: Services, title: string, fn: (ctx: CliContext) => Promise<number | boolean | void>): Promise<boolean> {
  return svc.jobs.run(title, (io) => fn(jobContext(svc, io)), svc.screen.current);
}

export function makeServices(ctx: CliContext, over: Partial<Omit<Services, "ctx">> = {}): Services {
  return {
    ctx,
    jobs: over.jobs ?? createJobs(),
    screen: over.screen ?? { current: "" },
    suspend: over.suspend ?? (async () => ({ ok: false, message: "no terminal" })),
    exit: over.exit ?? (() => undefined),
  };
}

export const ServicesContext = createContext<Services | undefined>(undefined);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error("no services");
  return s;
}

export function useJob(): JobState {
  const { jobs } = useServices();
  return useSyncExternalStore(jobs.subscribe, jobs.get);
}

const sticky = new WeakMap<Services, { values: Map<string, unknown>; subs: Set<() => void> }>();

/** State that outlives the screen: kept per Services, so leaving a screen (or a suspend, which remounts) keeps it. A job that outlives its screen still updates the new one. */
export function useSticky<T>(key: string, init: () => T): [T, (next: T | ((prev: T) => T)) => void] {
  const svc = useServices();
  let box = sticky.get(svc);
  if (!box) sticky.set(svc, (box = { values: new Map(), subs: new Set() }));
  const { values, subs } = box;
  if (!values.has(key)) values.set(key, init());
  const value = useSyncExternalStore(
    (fn) => (subs.add(fn), () => void subs.delete(fn)),
    () => values.get(key) as T,
  );
  const set = (next: T | ((prev: T) => T)) => {
    values.set(key, typeof next === "function" ? (next as (prev: T) => T)(values.get(key) as T) : next);
    for (const fn of subs) fn();
  };
  return [value, set];
}
