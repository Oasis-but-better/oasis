// The Mac's dev tools as they really are: git, gh, xcodebuild (with its simulator count) and Tailscale.
// Read from the tools themselves, never assumed. Sent in the snapshot as `tools` and again whenever a check changes something.

import type { ToolStatus } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";
import { TAILSCALE_APP_BIN } from "../server/tailnet.ts";

const version = (text: string): string | undefined => /\d+\.\d+(\.\d+)?/.exec(text)?.[0];

/** Count of devices in `xcrun simctl list devices available -j`; undefined when the output is not that JSON. */
export function countSimulators(json: string): number | undefined {
  try {
    const doc = JSON.parse(json) as { devices?: Record<string, unknown[]> };
    if (!doc.devices) return undefined;
    return Object.values(doc.devices).reduce((n, list) => n + (Array.isArray(list) ? list.length : 0), 0);
  } catch {
    return undefined;
  }
}

export async function probeTools(run: Runner, now: Date): Promise<ToolStatus[]> {
  const checked_at = now.toISOString();
  const missing = (name: ToolStatus["name"]): ToolStatus => ({ name, installed: false, checked_at });
  const simple = async (name: ToolStatus["name"], bin: string, args: string[]): Promise<ToolStatus> => {
    const r = await run.run(bin, args, { timeoutMs: 15_000 });
    if (r.notFound || r.code !== 0) return missing(name);
    const v = version(r.stdout);
    return { name, installed: true, ...(v ? { version: v } : {}), checked_at };
  };
  const xcode = async (): Promise<ToolStatus> => {
    const r = await run.run("xcodebuild", ["-version"], { timeoutMs: 20_000 });
    if (r.notFound || r.code !== 0) return missing("xcodebuild");
    const v = version(r.stdout);
    const sim = await run.run("xcrun", ["simctl", "list", "devices", "available", "-j"], { timeoutMs: 30_000 });
    const simulators = sim.code === 0 ? countSimulators(sim.stdout) : undefined;
    return { name: "xcodebuild", installed: true, ...(v ? { version: v } : {}), ...(simulators !== undefined ? { simulators } : {}), checked_at };
  };
  const tailscale = async (): Promise<ToolStatus> => {
    const a = await simple("tailscale", "tailscale", ["version"]);
    return a.installed ? a : simple("tailscale", TAILSCALE_APP_BIN, ["version"]);
  };
  return Promise.all([simple("git", "git", ["--version"]), simple("gh", "gh", ["--version"]), xcode(), tailscale()]);
}
