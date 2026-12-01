import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { parseMemoryFree, parsePower, readMachineStatus } from "./machineStatus.ts";

const batt = (src: string, rest: string) => `Now drawing from '${src}'\n -InternalBattery-0 (id=1)\t${rest} present: true`;

describe("machine status", () => {
  it("reads charging, discharging and charged batteries", () => {
    expect(parsePower(batt("AC Power", "61%; charging; 0:57 remaining"))).toEqual({ power_source: "ac", battery: { percent: 61, charging: true, charged: false, minutes_left: 57 } });
    expect(parsePower(batt("Battery Power", "80%; discharging; 3:10 remaining"))).toEqual({ power_source: "battery", battery: { percent: 80, charging: false, charged: false, minutes_left: 190 } });
    expect(parsePower(batt("AC Power", "100%; charged; 0:00 remaining"))).toEqual({ power_source: "ac", battery: { percent: 100, charging: false, charged: true } });
    expect(parsePower(batt("Battery Power", "50%; discharging; (no estimate)")).battery).toEqual({ percent: 50, charging: false, charged: false });
    expect(parsePower(batt("AC Power", "80%; AC attached; not charging")).battery).toEqual({ percent: 80, charging: false, charged: false });
  });

  it("a desktop has no battery; unreadable output is unknown", () => {
    expect(parsePower("Now drawing from 'AC Power'\n")).toEqual({ power_source: "ac" });
    expect(parsePower("")).toEqual({ power_source: "unknown" });
  });

  it("reads memory", () => {
    expect(parseMemoryFree("System-wide memory free percentage: 37%")).toBe(37);
    expect(parseMemoryFree("nope")).toBeUndefined();
  });

  it("survives failing commands", async () => {
    const s = await readMachineStatus({ run: async () => ({ code: 1, stdout: "", stderr: "x" }) }, new Date(0), tmpdir());
    expect(s).toMatchObject({ power_source: "unknown", read_at: "1970-01-01T00:00:00.000Z" });
    expect(s.battery).toBeUndefined();
    expect(s.memory_free_percent).toBeUndefined();
    expect(s.disk_total).toBeGreaterThan(0);
  });
});
