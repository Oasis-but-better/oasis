// `oasis factory`: manage AFK Sandcastle factory loops from the CLI.

import type { FactorySandbox } from "../contract/index.ts";
import type { Args } from "./args.ts";
import { flagStr } from "./args.ts";
import type { CliContext } from "./context.ts";
import { daemonSnapshot, workspaceCommand } from "./wsStore.ts";

export async function runFactory(ctx: CliContext, args: Args): Promise<number> {
  const [, sub, a1, a2] = args.positional;
  const { io } = ctx;

  if (!sub || sub === "status") {
    const snap = await daemonSnapshot(ctx);
    if (!snap) {
      io.say("daemon is not running (start with: oasis start)");
      return 1;
    }
    const states = snap.factory_states ?? [];
    const runs = snap.factory_runs ?? [];
    if (states.length === 0 && runs.length === 0) {
      io.say("No factory loops or runs yet.");
      return 0;
    }
    for (const s of states) {
      io.say(`${s.workspace}/${s.repo}: ${s.running ? `running (${s.phase}, iter ${s.iteration})` : "idle"} sandbox=${s.sandbox} conc=${s.max_concurrency}${s.last_error ? ` err=${s.last_error}` : ""}`);
    }
    for (const r of runs) {
      io.say(`  #${r.issue_number} [${r.phase}] ${r.branch}${r.pr_number ? ` PR #${r.pr_number}` : ""} — ${r.issue_title}${r.error ? ` (${r.error})` : ""}`);
    }
    return 0;
  }

  if (sub === "start") {
    if (!a1 || !a2) {
      io.say("usage: oasis factory start <workspace> <repo> [--sandbox seatbelt|docker|no-sandbox] [--concurrency N] [--no-merge]");
      return 1;
    }
    const sandbox = flagStr(args, "--sandbox") as FactorySandbox | undefined;
    const concStr = flagStr(args, "--concurrency");
    const model = flagStr(args, "--model");
    const autoMerge = !args.flags.has("--no-merge");
    const res = await workspaceCommand(ctx, "factory.start", {
      workspace: a1,
      repo: a2,
      ...(sandbox ? { sandbox } : {}),
      ...(concStr ? { max_concurrency: Number(concStr) } : {}),
      auto_merge: autoMerge,
      ...(model ? { model } : {}),
    });
    io.say(res.ok ? `factory started for ${a1}/${a2}` : (res.error ?? "factory.start failed"));
    return res.ok ? 0 : 1;
  }

  if (sub === "stop") {
    if (!a1 || !a2) {
      io.say("usage: oasis factory stop <workspace> <repo>");
      return 1;
    }
    const res = await workspaceCommand(ctx, "factory.stop", { workspace: a1, repo: a2 });
    io.say(res.ok ? `factory stopped for ${a1}/${a2}` : (res.error ?? "factory.stop failed"));
    return res.ok ? 0 : 1;
  }

  if (sub === "retry" || sub === "merge") {
    if (!a1) {
      io.say(`usage: oasis factory ${sub} <run-id>`);
      return 1;
    }
    const res = await workspaceCommand(ctx, sub === "retry" ? "factory.retry" : "factory.merge", { id: a1 });
    io.say(res.ok ? `factory ${sub} ok: ${a1}` : (res.error ?? `factory.${sub} failed`));
    return res.ok ? 0 : 1;
  }

  io.say("usage: oasis factory [status | start <ws> <repo> | stop <ws> <repo> | retry <id> | merge <id>]");
  return 1;
}
