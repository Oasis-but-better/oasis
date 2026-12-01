// The Mac's power source, battery, load, memory and disk, read without admin rights. Sent as `machine_status`.

import { statfs } from "node:fs/promises";
import { cpus, loadavg, totalmem, uptime } from "node:os";
import type { BatteryStatus, MachineStatus } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";

export const STATUS_EVERY_MS = 60_000;

/** `pmset -g batt`: the power source, and the internal battery when the Mac has one. */
export function parsePower(text: string): { power_source: MachineStatus["power_source"]; battery?: BatteryStatus } {
  const src = /Now drawing from '([^']+)'/.exec(text)?.[1];
  const power_source = src === "AC Power" ? "ac" : src === "Battery Power" ? "battery" : "unknown";
  const line = text.split("\n").find((l) => l.includes("InternalBattery"));
  const m = line && /(\d{1,3})%;\s*([^;]+);\s*(.*)/.exec(line);
  if (!m) return { power_source };
  const state = m[2]!.trim().toLowerCase();
  const left = /(\d+):(\d{2}) remaining/.exec(m[3]!);
  const minutes = left ? Number(left[1]) * 60 + Number(left[2]) : 0;
  return {
    power_source,
    battery: {
      percent: Math.min(100, Number(m[1])),
      charging: state === "charging" || state === "finishing charge",
      charged: state === "charged",
      // 0:00 means charged or still estimating.
      ...(minutes > 0 ? { minutes_left: minutes } : {}),
    },
  };
}

/** `memory_pressure -Q` → the free percentage macOS reports (caches count as free). */
export function parseMemoryFree(text: string): number | undefined {
  const m = /free percentage:\s*(\d{1,3})%/i.exec(text);
  return m ? Math.min(100, Number(m[1])) : undefined;
}

export async function readMachineStatus(runner: Runner, now: Date, home: string): Promise<MachineStatus> {
  const [batt, mem, disk] = await Promise.all([
    runner.run("pmset", ["-g", "batt"], { timeoutMs: 5_000 }),
    runner.run("memory_pressure", ["-Q"], { timeoutMs: 5_000 }),
    statfs(home).catch(() => undefined),
  ]);
  const free = mem.code === 0 ? parseMemoryFree(mem.stdout) : undefined;
  return {
    ...(batt.code === 0 ? parsePower(batt.stdout) : { power_source: "unknown" as const }),
    cpu_load: loadavg()[0] ?? 0,
    cpu_count: cpus().length,
    memory_total: totalmem(),
    ...(free !== undefined ? { memory_free_percent: free } : {}),
    ...(disk ? { disk_total: disk.blocks * disk.bsize, disk_free: disk.bavail * disk.bsize } : {}),
    uptime_s: Math.round(uptime()),
    read_at: now.toISOString(),
  };
}
