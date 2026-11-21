import type { Clock } from "./interfaces.ts";

export const systemClock: Clock = { now: () => new Date() };

/** Test clock: starts at a fixed time and moves only when told. */
export function fixedClock(start: string | Date = "2026-11-21T08:32:04.000Z"): Clock & { advance(ms: number): void } {
  let t = new Date(start).getTime();
  return { now: () => new Date(t), advance: (ms) => void (t += ms) };
}
