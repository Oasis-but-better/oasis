// `oasis hosts`: machine-level remote-control host serving for Claude Code and Antigravity.

import type { CliContext } from "./context.ts";
import { notTrusted } from "./hosts.ts";
import { jobLoaded } from "./launchd.ts";
import { claudeLabel } from "./paths.ts";
import { runTool } from "./runner.ts";
import { daemonSnapshot, listWorkspaces, readHostSettings, workspaceCommand } from "./wsStore.ts";

const USAGE = "usage: oasis hosts [status|enable|disable] [claude|agy]";

export async function runHosts(ctx: CliContext, sub: string | undefined, which: string | undefined): Promise<number> {
  const { io } = ctx;
  const action = sub ?? "status";
  if (!["status", "enable", "disable"].includes(action) || (which !== undefined && which !== "claude" && which !== "agy")) {
    io.say(USAGE);
    return 1;
  }

  if (action === "status") {
    const snap = await daemonSnapshot(ctx);
    const serving = snap
      ? { claude: snap.settings.serve_claude === true, agy: snap.settings.serve_agy === true }
      : readHostSettings(ctx);
    const active = listWorkspaces(ctx).filter((w) => !w.archived);
    if (!which || which === "claude") {
      io.say(`claude serving: ${serving.claude ? "on" : "off"}`);
      for (const w of active) {
        const loaded = await jobLoaded(ctx, claudeLabel(ctx.paths, w.id));
        io.say(`  ${w.id}: ${loaded ? "loaded" : "not loaded"}${notTrusted(ctx, w.id) ? " (exited: Workspace not trusted)" : ""}`);
      }
    }
    if (!which || which === "agy") {
      const r = await runTool(ctx.runner, ctx.paths.userHome, "agy", ["remote-control", "status"], { timeoutMs: 20_000 });
      io.say(`agy serving: ${serving.agy ? "on" : "off"}`);
      io.say(`agy host: ${r.notFound ? "agy not installed" : (r.stdout.trim() || r.stderr.trim() || `exit ${r.code}`)}`);
    }
    return 0;
  }

  const on = action === "enable";
  const args = {
    ...(!which || which === "claude" ? { serve_claude: on } : {}),
    ...(!which || which === "agy" ? { serve_agy: on } : {}),
  };
  const r = await workspaceCommand(ctx, "settings.update", args);
  if (!r.ok) {
    io.say(r.error ?? "settings.update failed");
    return 1;
  }
  if (!which || which === "claude") io.say(`claude serving ${on ? "on" : "off"}`);
  if (!which || which === "agy") io.say(`agy serving ${on ? "on" : "off"}`);
  return 0;
}
