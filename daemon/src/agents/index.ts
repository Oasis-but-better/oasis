export * from "./adapter.ts";
export * from "./agy.ts";
export * from "./brief.ts";
export * from "./claude.ts";
export * from "./fake.ts";
export * from "./runner.ts";
export * from "./spawn.ts";

import { fileURLToPath } from "node:url";
import type { InboxAgent } from "../contract/index.ts";
import type { Runner as CliRunner } from "../cli/runner.ts";
import { resolveCli, type AppFs } from "../daemon/desktopApps.ts";
import { agyAdapter } from "./agy.ts";
import type { Adapter } from "./adapter.ts";
import { claudeAdapter } from "./claude.ts";
import { fakeAdapter } from "./fake.ts";

/**
 * `process.execPath <own main> mcp-mail`: never from PATH. Under `tsx` (dev and tests) the main file is TypeScript,
 * so node needs the tsx loader in front; a built daemon runs plain JavaScript.
 */
export function mcpLaunchCommand(): { command: string; args: string[] } {
  const ts = import.meta.url.endsWith(".ts");
  const main = fileURLToPath(new URL(`../cli/main.${ts ? "ts" : "js"}`, import.meta.url));
  const loader = ts ? ["--import", import.meta.resolve("tsx")] : [];
  return { command: process.execPath, args: [...loader, main, "mcp-mail"] };
}

export function createAdapters(opts: { fake?: boolean; run?: CliRunner; dev?: boolean; agyModel?: string }): Record<InboxAgent, Adapter> {
  if (opts.fake) return { "claude-code": fakeAdapter("claude-code"), antigravity: fakeAdapter("antigravity") };
  return {
    "claude-code": claudeAdapter,
    antigravity: agyAdapter({ mcpName: opts.dev ? "oasis-dev" : "oasis", ...(opts.run ? { run: opts.run } : {}), ...(opts.agyModel ? { model: opts.agyModel } : {}) }),
  };
}

const BIN: Record<InboxAgent, { provider: "claude-code" | "antigravity"; bin: string }> = {
  "claude-code": { provider: "claude-code", bin: "claude" },
  antigravity: { provider: "antigravity", bin: "agy" },
};

/** The program for each agent, found like the readiness probe finds it (PATH, else the app's bundled one), never through a shell. */
export function binResolver(opts: { fake?: boolean; run?: CliRunner; appFs?: AppFs; userHome?: string }): (agent: InboxAgent) => Promise<string | undefined> {
  const cache = new Map<InboxAgent, { at: number; bin: string | undefined }>();
  return async (agent) => {
    if (opts.fake) return process.execPath;
    const hit = cache.get(agent);
    if (hit && Date.now() - hit.at < 60_000) return hit.bin;
    let bin: string | undefined;
    if (opts.run) {
      const r = await resolveCli(opts.run, BIN[agent].provider, BIN[agent].bin, opts.appFs, opts.userHome);
      bin = r.version.notFound ? undefined : r.bin;
    }
    cache.set(agent, { at: Date.now(), bin });
    return bin;
  };
}
