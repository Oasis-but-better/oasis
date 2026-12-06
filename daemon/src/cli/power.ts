// Power policy: when this Mac may sleep. `decide` is pure; the rest reads and applies with pmset through the Runner.
// Two kinds of Mac: desktop (no battery, no lid) and laptop. The policy lives in `~/.oasis/power.json`.

import { chownSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliContext } from "./context.ts";
import { installJob, jobEnv, removeJob } from "./launchd.ts";
import { cliEntry } from "./slots.ts";
import { POWER_LABEL } from "./paths.ts";
import type { Paths } from "./paths.ts";
import type { Runner } from "./runner.ts";

export type Rule = "awake" | "sleep";

export interface SourcePolicy {
  lidOpen: Rule;
  lidClosed: Rule;
  displaySleepMin: number;
}

export interface PowerPolicy {
  power: SourcePolicy;
  battery: SourcePolicy & { floorPercent: number };
}

export type MacKind = "desktop" | "laptop";

export interface PowerState {
  kind: MacKind;
  source: "power" | "battery";
  lidClosed: boolean;
  /** Null when there is no battery. */
  batteryPercent: number | null;
}

export const PROFILES = ["server", "laptop", "always"] as const;
export type Profile = (typeof PROFILES)[number];

export function profilePolicy(p: Profile): PowerPolicy {
  switch (p) {
    case "server":
      return { power: { lidOpen: "awake", lidClosed: "awake", displaySleepMin: 10 }, battery: { lidOpen: "awake", lidClosed: "sleep", displaySleepMin: 5, floorPercent: 20 } };
    case "laptop":
      return { power: { lidOpen: "sleep", lidClosed: "sleep", displaySleepMin: 10 }, battery: { lidOpen: "sleep", lidClosed: "sleep", displaySleepMin: 5, floorPercent: 20 } };
    case "always":
      return { power: { lidOpen: "awake", lidClosed: "awake", displaySleepMin: 10 }, battery: { lidOpen: "awake", lidClosed: "awake", displaySleepMin: 5, floorPercent: 20 } };
  }
}

/** The profile a Mac gets when the owner has not chosen one. */
export const defaultProfile = (kind: MacKind): Profile => (kind === "desktop" ? "server" : "laptop");

/** What to set `disablesleep` to. A desktop uses `power` only and has no lid. Below the battery floor the Mac may sleep. */
export function decide(state: PowerState, policy: PowerPolicy): { disablesleep: 0 | 1 } {
  const onBattery = state.kind === "laptop" && state.source === "battery";
  const rule = onBattery ? policy.battery : policy.power;
  const lid = state.kind === "laptop" && state.lidClosed ? "lidClosed" : "lidOpen";
  const belowFloor = onBattery && state.batteryPercent !== null && state.batteryPercent < policy.battery.floorPercent;
  return { disablesleep: rule[lid] === "awake" && !belowFloor ? 1 : 0 };
}

/** The `pmset` argument lists applied once. The changing `disablesleep` is the tick's job. */
export function staticSettings(policy: PowerPolicy, kind: MacKind): string[][] {
  const out: string[][] = [["-c", "displaysleep", String(policy.power.displaySleepMin)]];
  if (kind === "laptop") out.push(["-b", "displaysleep", String(policy.battery.displaySleepMin)]);
  const anyAwake = policy.power.lidOpen === "awake" || policy.power.lidClosed === "awake" || (kind === "laptop" && (policy.battery.lidOpen === "awake" || policy.battery.lidClosed === "awake"));
  if (anyAwake) out.push(["-a", "disksleep", "0"]);
  if (kind === "desktop") out.push(["-a", "autorestart", "1"], ["-a", "womp", "1"]);
  out.push(["-c", "sleep", policy.power.lidOpen === "awake" ? "0" : "1"]);
  // On battery the tick keeps the Mac awake, so the floor can let it sleep. Only a policy with no floor sets it for good.
  if (kind === "laptop") out.push(["-b", "sleep", policy.battery.lidOpen === "awake" && policy.battery.floorPercent === 0 ? "0" : "1"]);
  return out;
}

export function parseState(batt: string, ioreg: string): PowerState {
  const kind: MacKind = /InternalBattery/.test(batt) ? "laptop" : "desktop";
  const pct = /(\d+)%/.exec(batt)?.[1];
  return {
    kind,
    source: /Now drawing from 'Battery Power'/.test(batt) ? "battery" : "power",
    lidClosed: /"AppleClamshellState"\s*=\s*Yes/.test(ioreg),
    batteryPercent: kind === "laptop" && pct !== undefined ? Number(pct) : null,
  };
}

export async function readState(runner: Runner): Promise<PowerState> {
  const batt = await runner.run("pmset", ["-g", "batt"], { timeoutMs: 5_000 });
  const io = await runner.run("ioreg", ["-r", "-k", "AppleClamshellState"], { timeoutMs: 5_000 });
  return parseState(batt.stdout, io.stdout);
}

export async function sleepDisabled(runner: Runner): Promise<boolean> {
  const r = await runner.run("pmset", ["-g"], { timeoutMs: 5_000 });
  return /^\s*SleepDisabled\s+1/m.test(r.stdout);
}

// ---- policy file ----

const isRule = (v: unknown): v is Rule => v === "awake" || v === "sleep";
const isMin = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 600;

export function parsePolicy(j: unknown): PowerPolicy | undefined {
  const p = j as { power?: Partial<SourcePolicy>; battery?: Partial<PowerPolicy["battery"]> } | null;
  const ok = (s: Partial<SourcePolicy> | undefined) => s && isRule(s.lidOpen) && isRule(s.lidClosed) && isMin(s.displaySleepMin);
  if (!ok(p?.power) || !ok(p?.battery) || !isMin(p?.battery?.floorPercent) || (p?.battery?.floorPercent ?? 0) > 100) return undefined;
  return j as PowerPolicy;
}

/** Undefined when there is no policy yet. A damaged file throws: the tick must not guess. */
export function readPolicy(paths: Paths): PowerPolicy | undefined {
  let raw: string;
  try {
    raw = readFileSync(paths.powerFile, "utf8");
  } catch {
    return undefined;
  }
  const p = parsePolicy(JSON.parse(raw));
  if (!p) throw new Error(`${paths.powerFile} is not a valid power policy`);
  return p;
}

export function writePolicy(paths: Paths, policy: PowerPolicy, env: NodeJS.ProcessEnv = process.env): void {
  mkdirSync(dirname(paths.powerFile), { recursive: true });
  writeFileSync(paths.powerFile, JSON.stringify(policy, null, 2) + "\n");
  // Under sudo the file must stay the owner's.
  if (env.SUDO_UID && env.SUDO_GID) chownSync(paths.powerFile, Number(env.SUDO_UID), Number(env.SUDO_GID));
}

// ---- commands ----

const plistFile = (ctx: CliContext) => join(ctx.paths.launchDaemons, `${POWER_LABEL}.plist`);
const SUDO_HINT = "Run: sudo oasis power install";

async function pmset(ctx: CliContext, args: string[]) {
  return ctx.runner.run("pmset", args, { timeoutMs: 10_000 });
}

async function effective(ctx: CliContext): Promise<{ state: PowerState; policy: PowerPolicy }> {
  const state = await readState(ctx.runner);
  return { state, policy: readPolicy(ctx.paths) ?? profilePolicy(defaultProfile(state.kind)) };
}

/** Set `disablesleep` only when it differs from what the policy wants. Runs as root, every 30 s. */
export async function tick(ctx: CliContext): Promise<{ changed: boolean; disablesleep: 0 | 1 }> {
  const { state, policy } = await effective(ctx);
  const want = decide(state, policy).disablesleep;
  const now = (await sleepDisabled(ctx.runner)) ? 1 : 0;
  if (now === want) return { changed: false, disablesleep: want };
  await pmset(ctx, ["-a", "disablesleep", String(want)]);
  return { changed: true, disablesleep: want };
}

async function install(ctx: CliContext): Promise<number> {
  const { io } = ctx;
  if (ctx.uid !== 0) return (io.say(SUDO_HINT), 1);
  const { state, policy } = await effective(ctx);
  for (const args of staticSettings(policy, state.kind)) {
    const r = await pmset(ctx, args);
    if (r.code !== 0) return (io.say(`pmset ${args.join(" ")} failed: ${r.stderr.trim() || `exit ${r.code}`}`), 1);
  }
  const r = await installJob(
    ctx,
    plistFile(ctx),
    { label: POWER_LABEL, args: [ctx.nodePath, cliEntry(ctx), "power", "tick"], logFile: join(ctx.paths.logs, "power.log"), env: jobEnv(ctx), runAtLoad: true, startInterval: 30 },
    "system",
  );
  io.say(r.message);
  if (r.ok) await tick(ctx);
  return r.ok ? 0 : 1;
}

async function uninstall(ctx: CliContext): Promise<number> {
  if (ctx.uid !== 0) return (ctx.io.say("Run: sudo oasis power uninstall"), 1);
  await removeJob(ctx, plistFile(ctx), POWER_LABEL, "system");
  await pmset(ctx, ["-a", "disablesleep", "0"]);
  ctx.io.say("power job removed, disablesleep 0");
  return 0;
}

export async function powerStatusLines(ctx: CliContext): Promise<string[]> {
  const { state, policy } = await effective(ctx);
  const want = decide(state, policy).disablesleep;
  const assertions = (await ctx.runner.run("pmset", ["-g", "assertions"], { timeoutMs: 5_000 })).stdout
    .split("\n").filter((l) => /^\s+(PreventUserIdleSystemSleep|PreventSystemSleep|PreventUserIdleDisplaySleep)\s+[1-9]/.test(l)).map((l) => l.trim().replace(/\s+/g, " "));
  const onBattery = state.kind === "laptop" && state.source === "battery";
  const rule = onBattery ? policy.battery : policy.power;
  const lid = state.kind === "laptop" && state.lidClosed ? "lidClosed" : "lidOpen";
  return [
    `Mac: ${state.kind}`,
    `source: ${state.source === "battery" ? `battery ${state.batteryPercent ?? "?"}%` : "power"}`,
    `lid: ${state.kind === "desktop" ? "none" : state.lidClosed ? "closed" : "open"}`,
    `rule: ${rule[lid]} (${onBattery ? "battery" : "power"}, ${lid})`,
    `wanted disablesleep: ${want}`,
    `SleepDisabled: ${(await sleepDisabled(ctx.runner)) ? 1 : 0}`,
    `assertions: ${assertions.length > 0 ? assertions.join("; ") : "none"}`,
    `power job: ${(await ctx.runner.run("launchctl", ["print", `system/${POWER_LABEL}`])).code === 0 ? "installed" : "not installed"}`,
  ];
}

const USAGE = `usage: oasis power [status]
       oasis power set server|laptop|always
       oasis power rule power|battery lid-open|lid-closed awake|sleep
       oasis power rule power|battery display <minutes>
       oasis power rule battery floor <percent>
       sudo oasis power install | uninstall`;

export async function runPower(ctx: CliContext, args: string[]): Promise<number> {
  const { io, paths } = ctx;
  const [sub = "status", a, b, c] = args;
  switch (sub) {
    case "status":
      for (const l of await powerStatusLines(ctx)) io.say(l);
      return 0;
    case "tick": {
      const r = await tick(ctx);
      io.say(`disablesleep ${r.disablesleep}${r.changed ? " (changed)" : ""}`);
      return 0;
    }
    case "set": {
      if (!PROFILES.includes(a as Profile)) return (io.say(USAGE), 1);
      writePolicy(paths, profilePolicy(a as Profile), ctx.env);
      io.say(`power policy saved: ${a}`);
      return ctx.uid === 0 ? install(ctx) : (io.say(SUDO_HINT), 0);
    }
    case "rule": {
      const policy = readPolicy(paths) ?? profilePolicy(defaultProfile((await readState(ctx.runner)).kind));
      if (a !== "power" && a !== "battery") return (io.say(USAGE), 1);
      const src = policy[a];
      if ((b === "lid-open" || b === "lid-closed") && isRule(c)) src[b === "lid-open" ? "lidOpen" : "lidClosed"] = c;
      else if (b === "display" && isMin(Number(c))) src.displaySleepMin = Number(c);
      else if (a === "battery" && b === "floor" && isMin(Number(c)) && Number(c) <= 100) policy.battery.floorPercent = Number(c);
      else return (io.say(USAGE), 1);
      writePolicy(paths, policy, ctx.env);
      io.say(`power policy saved: ${a} ${b} ${c}`);
      return ctx.uid === 0 ? install(ctx) : (io.say(SUDO_HINT), 0);
    }
    case "install":
      return install(ctx);
    case "uninstall":
      return uninstall(ctx);
    default:
      io.say(USAGE);
      return 1;
  }
}
