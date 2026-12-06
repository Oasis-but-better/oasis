// Power policy: when this Mac may sleep. `decide` is pure; the rest reads and applies with pmset through the Runner.
// Two kinds of Mac: desktop (no battery, no lid) and laptop. The policy lives in `~/.oasis/power.json`.

import { chmodSync, chownSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliContext } from "./context.ts";
import { installJob, mkdirOwned, removeJob } from "./launchd.ts";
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

/**
 * What to set `disablesleep` to. It is 1 only for "awake with the lid closed": lid-open "awake" is the static `pmset sleep 0`.
 * A desktop uses `power` only and has no lid. Below the battery floor the Mac may sleep.
 */
export function decide(state: PowerState, policy: PowerPolicy): { disablesleep: 0 | 1 } {
  const onBattery = state.kind === "laptop" && state.source === "battery";
  const rule = onBattery ? policy.battery : policy.power;
  const lidClosed = state.kind === "laptop" && state.lidClosed;
  const belowFloor = onBattery && state.batteryPercent !== null && state.batteryPercent < policy.battery.floorPercent;
  return { disablesleep: lidClosed && rule.lidClosed === "awake" && !belowFloor ? 1 : 0 };
}

/**
 * What `pmset -b sleep` should be (laptop only; null on a desktop): 0 when the battery lid-open rule is awake and the charge is
 * at or above the floor, else 1 (the macOS default). Unknown charge does not trip the floor.
 */
export function decideBatterySleep(state: PowerState, policy: PowerPolicy): 0 | 1 | null {
  if (state.kind !== "laptop") return null;
  const below = state.batteryPercent !== null && state.batteryPercent < policy.battery.floorPercent;
  return policy.battery.lidOpen === "awake" && !below ? 0 : 1;
}

/** Whether the Mac should be held awake with the lid open (the daemon's `caffeinate`). Below the battery floor it may sleep. */
export function holdsAwake(onBattery: boolean, batteryPercent: number | null, policy: PowerPolicy): boolean {
  const rule = onBattery ? policy.battery : policy.power;
  const belowFloor = onBattery && batteryPercent !== null && batteryPercent < policy.battery.floorPercent;
  return rule.lidOpen === "awake" && !belowFloor;
}

/** The `pmset` argument lists applied once. The changing `disablesleep` is the tick's job. */
export function staticSettings(policy: PowerPolicy, kind: MacKind): string[][] {
  const out: string[][] = [["-c", "displaysleep", String(policy.power.displaySleepMin)]];
  if (kind === "laptop") out.push(["-b", "displaysleep", String(policy.battery.displaySleepMin)]);
  const anyAwake = policy.power.lidOpen === "awake" || policy.power.lidClosed === "awake" || (kind === "laptop" && (policy.battery.lidOpen === "awake" || policy.battery.lidClosed === "awake"));
  if (anyAwake) out.push(["-a", "disksleep", "0"]);
  if (kind === "desktop") out.push(["-a", "autorestart", "1"], ["-a", "womp", "1"]);
  // Lid-open "awake" is static; the tick only handles lid-closed (`disablesleep`).
  out.push(["-c", "sleep", policy.power.lidOpen === "awake" ? "0" : "1"]);
  if (kind === "laptop") out.push(["-b", "sleep", policy.battery.lidOpen === "awake" ? "0" : "1"]);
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
  // JSON.parse turns 5.0 into 5: judge the text too, so TS and the root script agree that only plain integers count.
  const p = /:\s*-?\d+(?:\.|[eE])/.test(raw) ? undefined : parsePolicy(JSON.parse(raw));
  if (!p) throw new Error(`${paths.powerFile} is not a valid power policy`);
  return p;
}

export function writePolicy(paths: Paths, policy: PowerPolicy, env: NodeJS.ProcessEnv = process.env): void {
  mkdirOwned(dirname(paths.powerFile), env);
  writeFileSync(paths.powerFile, JSON.stringify(policy, null, 2) + "\n");
  // Under sudo the file must stay the owner's.
  if (env.SUDO_UID && env.SUDO_GID) chownSync(paths.powerFile, Number(env.SUDO_UID), Number(env.SUDO_GID));
}

// ---- the root tick script ----

export interface TickScriptPaths {
  pmset: string;
  ioreg: string;
  plutil: string;
  /** The owner's `power.json`, baked in at install. */
  policyFile: string;
}

export const REAL_TOOLS = { pmset: "/usr/bin/pmset", ioreg: "/usr/sbin/ioreg", plutil: "/usr/bin/plutil" } as const;

const shq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/**
 * The script the root LaunchDaemon runs: bash plus macOS built-ins only. It reads the owner's `power.json`, applies the
 * same rules as `decide` and `decideBatterySleep`, and calls `pmset` only on change. No Node and no user-writable code runs as root.
 * A policy that is missing, not a regular file, not JSON (XML and binary plists), or invalid (as `parsePolicy` judges: integers are integers, rules are strings) means "no awake": disablesleep 0, battery sleep 1.
 */
export function renderTickScript(t: TickScriptPaths): string {
  return `#!/bin/bash
# Generated by \`sudo oasis power install\`. Runs as root every 30 s. Do not edit: install again instead.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
PMSET=${shq(t.pmset)}
IOREG=${shq(t.ioreg)}
PLUTIL=${shq(t.plutil)}
POLICY=${shq(t.policyFile)}

say() { echo "$(date '+%Y-%m-%d %H:%M:%S') $*"; }
# The policy is read once into a root-only copy; every check and extract uses the copy.
COPY="$(mktemp "\${TMPDIR:-/tmp}/oasis-power.XXXXXX")" || exit 0
trap 'rm -f "$COPY"' EXIT
get() { "$PLUTIL" -extract "$1" raw -o - "$COPY" 2>/dev/null; }
# plutil -type tells integer from float and string; raw output cannot.
type_of() { "$PLUTIL" -type "$1" "$COPY" 2>/dev/null; }
# int KEY MAX: the key is a JSON integer from 0 to MAX
int() { local v; [ "$(type_of "$1")" = integer ] || return 1; v="$(get "$1")"; case "$v" in ''|*[!0-9]*) return 1 ;; esac; [ "\${#v}" -le 4 ] && [ "$v" -le "$2" ]; }
rule_ok() { local v; [ "$(type_of "$1")" = string ] || return 1; v="$(get "$1")"; [ "$v" = awake ] || [ "$v" = sleep ]; }

batt="$("$PMSET" -g batt 2>/dev/null)"
kind=desktop
case "$batt" in *InternalBattery*) kind=laptop ;; esac
src=power
if [ "$kind" = laptop ]; then
  case "$batt" in *"Now drawing from 'Battery Power'"*) src=battery ;; esac
fi
pct=""
if [ "$kind" = laptop ]; then pct="$(printf '%s\n' "$batt" | grep -Eo '[0-9]+%' | head -1 | tr -d '%')"; fi
lid=open
if [ "$kind" = laptop ] && "$IOREG" -r -k AppleClamshellState 2>/dev/null | grep -Eq '"AppleClamshellState"[[:space:]]*=[[:space:]]*Yes'; then lid=closed; fi

valid=1
if [ -f "$POLICY" ] && [ ! -L "$POLICY" ] && [ -r "$POLICY" ] && head -c 65536 "$POLICY" > "$COPY" 2>/dev/null \\
   && [ "$(tr -d ' \\t\\r\\n' < "$COPY" | head -c 1)" = "{" ]; then
  for k in power.lidOpen power.lidClosed battery.lidOpen battery.lidClosed; do rule_ok "$k" || valid=0; done
  int power.displaySleepMin 600 || valid=0
  int battery.displaySleepMin 600 || valid=0
  int battery.floorPercent 100 || valid=0
else
  valid=0
fi

want=0
bsleep=1
if [ "$valid" = 1 ]; then
  key=lidOpen
  [ "$lid" = closed ] && key=lidClosed
  rule="$(get "$src.$key")"
  floor="$(get battery.floorPercent)"
  below=0
  [ -n "$pct" ] && [ "$pct" -lt "$floor" ] && below=1
  # lid closed awake: disablesleep. On battery below the floor the Mac may sleep.
  if [ "$lid" = closed ] && [ "$rule" = awake ] && { [ "$src" = power ] || [ "$below" = 0 ]; }; then want=1; fi
  # lid open awake on battery: static sleep 0, but not below the floor.
  [ "$(get battery.lidOpen)" = awake ] && [ "$below" = 0 ] && bsleep=0
else
  say "policy missing or damaged; falling back to no awake"
fi

now=0
"$PMSET" -g 2>/dev/null | grep -Eq '^[[:space:]]*SleepDisabled[[:space:]]+1' && now=1
if [ "$now" != "$want" ]; then
  "$PMSET" -a disablesleep "$want" && say "disablesleep $want ($src, lid $lid)"
fi
if [ "$kind" = laptop ]; then
  bnow="$("$PMSET" -g custom 2>/dev/null | awk '/^Battery Power:/{b=1;next} /^[A-Za-z].*:[[:space:]]*$/{b=0} b && $1=="sleep"{print $2;exit}')"
  if [ "$bnow" != "$bsleep" ]; then
    "$PMSET" -b sleep "$bsleep" && say "battery sleep $bsleep"
  fi
fi
exit 0
`;
}

/** What the root check needs from the system; injected so tests can pose as root. */
export interface TickSys {
  uid: number | undefined;
  statDir: (p: string) => { uid: number; mode: number };
  chown: (p: string, uid: number, gid: number) => void;
}
const realSys: TickSys = { uid: process.getuid?.(), statDir: (p) => statSync(p), chown: chownSync };

/**
 * Write the tick script root-owned (root:wheel 0755), atomically. Refuses a symlink at the path or as its folder,
 * and (as root) a folder or ancestor that is not root-owned or that others can write to.
 */
export function installTickScript(file: string, text: string, sys: TickSys = realSys): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  if (lstatSync(dir).isSymbolicLink()) throw new Error(`${dir} is a symlink; refusing to install the power script there`);
  const isRoot = sys.uid === 0;
  if (isRoot) {
    // The folder and every ancestor up to /: root-owned, not group- or other-writable.
    for (let d = dir; ; d = dirname(d)) {
      const st = sys.statDir(d);
      if (st.uid !== 0 || (st.mode & 0o022) !== 0) throw new Error(`${d} is not root-owned and closed to others; refusing`);
      if (dirname(d) === d) break;
    }
  }
  try {
    if (lstatSync(file).isSymbolicLink()) throw new Error(`${file} is a symlink; refusing to overwrite it`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = `${file}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, text, { mode: 0o755, flag: "wx" });
  chmodSync(tmp, 0o755);
  if (isRoot) sys.chown(tmp, 0, 0);
  renameSync(tmp, file);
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
  // The script reads the policy file: make sure it exists (owned by the owner, not root).
  if (readPolicy(ctx.paths) === undefined) writePolicy(ctx.paths, policy, ctx.env);
  try {
    installTickScript(ctx.paths.powerTick, renderTickScript({ ...REAL_TOOLS, policyFile: ctx.paths.powerFile }));
  } catch (e) {
    return (io.say((e as Error).message), 1);
  }
  const r = await installJob(
    ctx,
    plistFile(ctx),
    { label: POWER_LABEL, args: [ctx.paths.powerTick], logFile: ctx.paths.powerLog, runAtLoad: true, startInterval: 30 },
    "system",
  );
  io.say(r.message);
  return r.ok ? 0 : 1;
}

async function uninstall(ctx: CliContext): Promise<number> {
  if (ctx.uid !== 0) return (ctx.io.say("Run: sudo oasis power uninstall"), 1);
  await removeJob(ctx, plistFile(ctx), POWER_LABEL, "system");
  rmSync(ctx.paths.powerTick, { force: true });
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
