import { describe, expect, it } from "vitest";
import type { KeepAwakeMode, KeepAwakeState } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { fixedClock } from "../core/clock.ts";
import { KeepAwake, parseOnBattery, type AwakeHandle } from "./keepAwake.ts";

const AC = "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t100%; charged; 0:00 remaining present: true";
const BATT = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging; 3:10 remaining present: true";

function kit(opts: { mode?: KeepAwakeMode; onBattery?: boolean; batt?: string } = {}) {
  const clock = fixedClock();
  const spawned: { args: string[]; killed: boolean; exit?: () => void }[] = [];
  const changes: KeepAwakeState[] = [];
  const env = { mode: opts.mode ?? "always", onBattery: opts.onBattery ?? false, until: undefined as string | undefined, batt: opts.batt ?? AC };
  const runner: Runner = { run: async () => ({ code: 0, stdout: env.batt, stderr: "" }) };
  const ka = new KeepAwake({
    clock, runner, pid: 4242,
    spawner: (args): AwakeHandle => {
      const rec: (typeof spawned)[number] = { args, killed: false };
      spawned.push(rec);
      return { kill: () => void (rec.killed = true), onExit: (cb) => void (rec.exit = cb) };
    },
    mode: () => env.mode, onBattery: () => env.onBattery, until: () => env.until,
    onChange: (s) => changes.push(s),
  });
  return { clock, spawned, changes, env, ka };
}

describe("KeepAwake", () => {
  it("parses the power source", () => {
    expect(parseOnBattery(BATT)).toBe(true);
    expect(parseOnBattery(AC)).toBe(false);
  });

  it("off never spawns", async () => {
    const k = kit({ mode: "off" });
    await k.ka.tick();
    expect(k.spawned).toHaveLength(0);
    expect(k.ka.state).toEqual({ held: false, reason: "Off", on_battery: false });
  });

  it("always holds caffeinate -i -w <pid> once", async () => {
    const k = kit({ mode: "always" });
    await k.ka.tick();
    await k.ka.tick();
    expect(k.spawned).toHaveLength(1);
    expect(k.spawned[0]!.args).toEqual(["-i", "-w", "4242"]);
    expect(k.ka.state).toEqual({ held: true, reason: "Always on", on_battery: false });
  });

  it("the old while_working setting holds like always", async () => {
    const k = kit({ mode: "while_working" });
    await k.ka.tick();
    expect(k.ka.state).toMatchObject({ held: true, reason: "Always on" });
  });

  it("timed holds until its end, then releases", async () => {
    const k = kit({ mode: "timed" });
    k.env.until = new Date(k.clock.now().getTime() + 60 * 60_000).toISOString();
    await k.ka.tick();
    expect(k.ka.state).toMatchObject({ held: true, reason: "Timed", until: k.env.until });
    k.clock.advance(60 * 60_000 - 1000);
    k.ka.evaluate();
    expect(k.ka.state.held).toBe(true);
    k.clock.advance(2000);
    k.ka.evaluate();
    expect(k.ka.state).toEqual({ held: false, reason: "Timer ended", on_battery: false });
    expect(k.spawned[0]!.killed).toBe(true);
  });

  it("timed without an end does not hold", async () => {
    const k = kit({ mode: "timed" });
    await k.ka.tick();
    expect(k.ka.state.held).toBe(false);
  });

  it("drops the assertion on battery unless allowed", async () => {
    const k = kit({ mode: "always", batt: BATT });
    await k.ka.tick();
    expect(k.ka.state).toEqual({ held: false, reason: "On battery", on_battery: true });
    expect(k.spawned).toHaveLength(0);
    k.env.onBattery = true;
    k.ka.evaluate();
    expect(k.ka.state).toMatchObject({ held: true, on_battery: true });
    expect(k.spawned).toHaveLength(1);
  });

  it("polls the battery at most once a minute", async () => {
    const k = kit({ mode: "always" });
    let calls = 0;
    const ka = new KeepAwake({ clock: k.clock, runner: { run: async () => (calls++, { code: 0, stdout: AC, stderr: "" }) }, pid: 1, spawner: () => ({ kill() {}, onExit() {} }), mode: () => "always", onBattery: () => false, until: () => undefined });
    await ka.tick();
    k.clock.advance(30_000);
    await ka.tick();
    expect(calls).toBe(1);
    k.clock.advance(31_000);
    await ka.tick();
    expect(calls).toBe(2);
  });

  it("a setting change to off kills the child; stop kills it too", async () => {
    const k = kit({ mode: "always" });
    await k.ka.tick();
    k.env.mode = "off";
    k.ka.evaluate();
    expect(k.spawned[0]!.killed).toBe(true);
    k.env.mode = "always";
    k.ka.evaluate();
    expect(k.spawned).toHaveLength(2);
    k.ka.stop();
    expect(k.spawned[1]!.killed).toBe(true);
  });

  it("reports an unexpected child exit as not held and respawns on the next evaluation", async () => {
    const k = kit({ mode: "always" });
    await k.ka.tick();
    k.spawned[0]!.exit!();
    expect(k.ka.state).toMatchObject({ held: false, reason: "Unavailable" });
    k.ka.evaluate();
    expect(k.spawned).toHaveLength(2);
    expect(k.ka.state.held).toBe(true);
  });

  it("emits only on change", async () => {
    const k = kit({ mode: "always" });
    await k.ka.tick();
    await k.ka.tick();
    expect(k.changes).toHaveLength(1);
  });
});

describe("KeepAwake with a power policy", () => {
  const withPolicy = (hold: boolean | undefined, mode: KeepAwakeMode) => {
    const clock = fixedClock();
    const spawned: unknown[] = [];
    const ka = new KeepAwake({
      clock, runner: { run: async () => ({ code: 0, stdout: AC, stderr: "" }) }, pid: 1,
      spawner: () => (spawned.push(1), { kill() {}, onExit() {} }),
      mode: () => mode, onBattery: () => true, until: () => undefined, policyHold: () => hold,
    });
    return { ka, spawned };
  };
  it("the policy wins over the setting, both ways", async () => {
    const off = withPolicy(false, "always");
    await off.ka.tick();
    expect(off.spawned).toHaveLength(0);
    expect(off.ka.state.reason).toBe("Power policy: may sleep");
    const on = withPolicy(true, "off");
    await on.ka.tick();
    expect(on.spawned).toHaveLength(1);
    expect(on.ka.state).toMatchObject({ held: true, reason: "Power policy" });
  });
  it("no policy: the setting decides", async () => {
    const k = withPolicy(undefined, "always");
    await k.ka.tick();
    expect(k.spawned).toHaveLength(1);
  });
});
