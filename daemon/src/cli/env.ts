// `oasis env` and `oasis run`: the workspace environment from the terminal.
// Values come from a hidden prompt or stdin, never from argv. Docs: daemon/environment.md.

import type { EnvState } from "../contract/index.ts";
import type { CliContext } from "./context.ts";

export const ENV_USAGE = `usage:
  oasis env list <workspace>
  oasis env set <workspace> <NAME> [--stdin] [--yes]   value from a hidden prompt or stdin
  oasis env remove <workspace> <NAME>
  oasis env approve <workspace> <repo> <profile> | --setup   approve what the manifest runs`;

export const RUN_USAGE = "usage: oasis run <profile> [--repo <repo>] [--stop] [--setup] [--workspace <id>]";

interface Opts {
  flags: Map<string, string | true>;
}
const flag = (o: Opts, name: string) => {
  const v = o.flags.get(name);
  return typeof v === "string" && v !== "" ? v : undefined;
};

export async function runEnv(ctx: CliContext, rest: string[], o: Opts): Promise<number> {
  const { io } = ctx;
  const [sub, workspace, a, b] = rest;
  if (!ctx.link || !sub || !workspace) {
    io.say(ENV_USAGE);
    return 1;
  }
  const link = await ctx.link().catch((e: Error) => (io.say(`oasis: ${e.message}`), undefined));
  if (!link) return 1;
  try {
    switch (sub) {
      case "list": {
        const r = await link.command("env.list", { workspace });
        if (!r.ok) return fail(ctx, r.error);
        const s = r.result as unknown as EnvState;
        for (const v of s.vars) io.say(`${v.name}  ${v.kind}  ${v.repo}${v.required ? "  required" : ""}  ${v.tier}  ${v.status}`);
        for (const p of s.profiles) io.say(`profile ${p.repo}:${p.name}  ${p.approved ? "approved" : "NOT approved"}  ${p.run}`);
        for (const x of s.setup) io.say(`setup ${x.repo}  ${x.approved ? "approved" : "NOT approved"}  ${x.commands.join(" && ")}`);
        for (const p of s.problems ?? []) io.say(`problem ${p.repo}: ${p.message}`);
        if (!s.vars.length && !s.profiles.length) io.say("no environment manifest");
        return 0;
      }
      case "set": {
        if (!a) return (io.say(ENV_USAGE), 1);
        const value = (o.flags.has("--stdin") ? (await ctx.readStdin?.()) ?? "" : await io.askSecret(`${a}: `)).replace(/\r?\n$/, "");
        let r = await link.command("env.set", { workspace, name: a, value, by: "mac" });
        if (!r.ok && (r.error === "needs_confirm" || r.result?.error === "needs_confirm")) {
          const go = o.flags.has("--yes") || (await io.confirm(`${a} looks like a production value. Store it anyway?`, false));
          if (!go) return (io.say("not stored"), 1);
          r = await link.command("env.set", { workspace, name: a, value, confirm: true, by: "mac" });
        }
        if (!r.ok) return fail(ctx, r.error);
        io.say(`${a} stored`);
        return 0;
      }
      case "remove": {
        if (!a) return (io.say(ENV_USAGE), 1);
        const r = await link.command("env.remove", { workspace, name: a });
        if (!r.ok) return fail(ctx, r.error);
        io.say(`${a} removed`);
        return 0;
      }
      case "approve": {
        const setup = o.flags.has("--setup");
        const repo = a;
        const name = setup ? undefined : b;
        if (!repo || (!setup && !name)) return (io.say(ENV_USAGE), 1);
        const l = await link.command("env.list", { workspace });
        if (!l.ok) return fail(ctx, l.error);
        const s = l.result as unknown as EnvState;
        const hash = setup ? s.setup.find((x) => x.repo === repo)?.hash : s.profiles.find((p) => p.repo === repo && p.name === name)?.hash;
        if (!hash) return (io.say(`no ${setup ? "setup" : `profile ${name}`} in ${repo}`), 1);
        const r = await link.command("env.approve", { workspace, repo, kind: setup ? "setup" : "profile", ...(name ? { name } : {}), hash });
        if (!r.ok) return fail(ctx, r.error);
        io.say(`approved ${setup ? "setup" : name} in ${repo}`);
        return 0;
      }
      default:
        io.say(ENV_USAGE);
        return 1;
    }
  } finally {
    link.close();
  }
}

/** `oasis run <profile>`: inside a task the per-task token and port come from the environment; on a terminal the paired device token. */
export async function runProfile(ctx: CliContext, rest: string[], o: Opts): Promise<number> {
  const { io } = ctx;
  const profile = rest[0];
  const stop = o.flags.has("--stop");
  const setup = o.flags.has("--setup");
  if (!ctx.link || (!profile && !setup)) {
    io.say(RUN_USAGE);
    return 1;
  }
  // Inside a task the variable is always set. Present but empty means a broken task environment: never fall back to the
  // device token (user scope) or local pairing.
  const inTask = Object.hasOwn(ctx.env, "OASIS_TASK_TOKEN");
  const taskToken = ctx.env.OASIS_TASK_TOKEN;
  if (inTask && !taskToken?.trim()) {
    io.say("oasis: OASIS_TASK_TOKEN is set but empty. This task has no run token; ask the lead to restart the task.");
    return 1;
  }
  const link = await ctx.link(inTask ? taskToken : undefined).catch((e: Error) => (io.say(`oasis: ${e.message}`), undefined));
  if (!link) return 1;
  try {
    const repo = flag(o, "--repo");
    const workspace = flag(o, "--workspace");
    const r = await link.command(
      "env.run",
      {
        ...(profile ? { profile } : {}),
        ...(repo ? { repo } : {}),
        ...(stop ? { stop: true } : {}),
        ...(setup ? { setup: true } : {}),
        ...(workspace ? { workspace } : {}),
        cwd: ctx.cwd ?? process.cwd(),
      },
      (chunk) => io.write?.(chunk),
    );
    const res = r.result as { ok?: boolean; exit?: number | null; url?: string; ready?: boolean; message?: string } | undefined;
    if (!r.ok) return fail(ctx, r.error);
    if (res?.url) io.say(`running at ${res.url}`);
    if (res?.message) io.say(res.message);
    return res?.ok === false ? res.exit || 1 : 0;
  } finally {
    link.close();
  }
}

function fail(ctx: CliContext, error: string | undefined): number {
  ctx.io.say(`oasis: ${error ?? "failed"}`);
  return 1;
}
