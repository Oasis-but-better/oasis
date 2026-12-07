// Keeps the Mac from idle-sleeping while the daemon needs it: `caffeinate -i -w <daemon pid>` (the display may still sleep).
// `always` holds it all the time, `timed` until its end, `off` never. It prevents idle sleep only: a closed lid still sleeps.
// On battery the assertion is dropped unless `keep_awake_on_battery` is set. Spawner, runner and clock are injected for tests.
// When the Mac has a power policy (`~/.oasis/power.json`), `policyHold` decides instead and the setting is ignored.

import { spawn } from "node:child_process";
import type { KeepAwakeMode, KeepAwakeState } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import type { Clock } from "../core/index.ts";

/** A running `caffeinate`. */
export interface AwakeHandle {
  kill(): void;
  /** Called once when the child ends by itself. */
  onExit(cb: () => void): void;
}
export type AwakeSpawner = (args: string[]) => AwakeHandle;

export const BATTERY_POLL_MS = 60_000;
export const TICK_MS = 15_000;

export const realSpawner: AwakeSpawner = (args) => {
  const child = spawn("caffeinate", args, { stdio: "ignore" });
  child.on("error", () => undefined); // no caffeinate on this OS: not held
  return {
    kill: () => void child.kill("SIGTERM"),
    onExit: (cb) => {
      let done = false;
      const once = () => (done ? undefined : ((done = true), cb()));
      child.on("exit", once);
      child.on("error", once);
    },
  };
};

/** True when `pmset -g batt` says the Mac runs on battery. */
export function parseOnBattery(text: string): boolean {
  return /Now drawing from 'Battery Power'/.test(text);
}

/** The battery state `pmset -g batt` reports; `percent` is null with no battery. */
export interface PowerSnapshot {
  onBattery: boolean;
  percent: number | null;
}

export interface KeepAwakeDeps {
  spawner: AwakeSpawner;
  runner: Runner;
  clock: Clock;
  pid: number;
  mode: () => KeepAwakeMode;
  onBattery: () => boolean;
  /** End of a `timed` hold (ISO). */
  until: () => string | undefined;
  /** Undefined when there is no power policy; else whether the policy wants the Mac held awake (lid open). */
  policyHold?: (s: PowerSnapshot) => boolean | undefined;
  /** Called when `held`, `reason` or the battery flag changes. */
  onChange?: (s: KeepAwakeState) => void;
}

export class KeepAwake {
  private handle: AwakeHandle | undefined;
  private battery = false;
  private percent: number | null = null;
  private batteryAt = Number.NEGATIVE_INFINITY;
  private last: KeepAwakeState = { held: false, reason: "Off", on_battery: false };
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly d: KeepAwakeDeps) {}

  get state(): KeepAwakeState {
    return this.last;
  }

  /** Reads the battery state when the last read is older than the poll interval (or `force`). */
  async pollBattery(force = false): Promise<void> {
    const now = this.d.clock.now().getTime();
    if (!force && now - this.batteryAt < BATTERY_POLL_MS) return;
    this.batteryAt = now;
    const r = await this.d.runner.run("pmset", ["-g", "batt"], { timeoutMs: 5_000 });
    if (r.code === 0) {
      this.battery = parseOnBattery(r.stdout);
      const pct = /InternalBattery/.test(r.stdout) ? /(\d+)%/.exec(r.stdout)?.[1] : undefined;
      this.percent = pct !== undefined ? Number(pct) : null;
    }
  }

  /** What the assertion should be right now. Pure over the inputs and the clock. */
  private decide(): { hold: boolean; reason: string; until?: string } {
    const byPolicy = this.d.policyHold?.({ onBattery: this.battery, percent: this.percent });
    if (byPolicy !== undefined) return byPolicy ? { hold: true, reason: "Power policy" } : { hold: false, reason: "Power policy: may sleep" };
    const mode = this.d.mode();
    if (mode === "off") return { hold: false, reason: "Off" };
    if (this.battery && !this.d.onBattery()) return { hold: false, reason: "On battery" };
    if (mode !== "timed") return { hold: true, reason: "Always on" };
    const until = this.d.until();
    return until && Date.parse(until) > this.d.clock.now().getTime()
      ? { hold: true, reason: "Timed", until }
      : { hold: false, reason: "Timer ended" };
  }

  /** Applies the decision: spawns or kills caffeinate, and reports a change. Call after a setting, work or battery change. */
  evaluate(): KeepAwakeState {
    const { hold, reason, until } = this.decide();
    if (hold && !this.handle) {
      const h = this.d.spawner(["-i", "-w", String(this.d.pid)]);
      this.handle = h;
      // The child died by itself (killed from outside, or no caffeinate here): report not held. The next tick tries again.
      h.onExit(() => {
        if (this.handle !== h) return;
        this.handle = undefined;
        this.publish("Unavailable");
      });
    } else if (!hold && this.handle) {
      const h = this.handle;
      this.handle = undefined;
      h.kill();
    }
    return this.publish(reason, until);
  }

  private publish(reason: string, until?: string): KeepAwakeState {
    const next: KeepAwakeState = { held: this.handle !== undefined, reason, on_battery: this.battery, ...(until ? { until } : {}) };
    const changed = next.held !== this.last.held || next.reason !== this.last.reason || next.on_battery !== this.last.on_battery || next.until !== this.last.until;
    this.last = next;
    if (changed) this.d.onChange?.(next);
    return next;
  }

  /** One timer step: battery poll (at most once a minute), then evaluate. */
  async tick(): Promise<void> {
    await this.pollBattery();
    this.evaluate();
  }

  start(): () => void {
    void this.tick().catch(() => undefined);
    this.timer = setInterval(() => void this.tick().catch(() => undefined), TICK_MS);
    this.timer.unref();
    return () => this.stop();
  }

  /** Kills the child. Safe to call twice. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    const h = this.handle;
    this.handle = undefined;
    h?.kill();
  }
}
