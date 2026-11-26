// `oasis env` and `oasis run` with a fake daemon link: values never come from argv, a production value asks again,
// run output streams through, and the task token from the environment selects the no-snapshot connection.

import { describe, expect, it } from "vitest";
import type { CliContext, DaemonLink } from "./context.ts";
import { runCli } from "./main.ts";

interface Sent { cmd: string; args: Record<string, unknown> }

function kit(opts: { reply?: (s: Sent) => { ok: boolean; error?: string; result?: Record<string, unknown> }; env?: Record<string, string>; secret?: string; stdin?: string; yes?: boolean } = {}) {
  const said: string[] = [];
  const sent: Sent[] = [];
  const tokens: (string | undefined)[] = [];
  const link: DaemonLink = {
    async command(cmd, args, onRun) {
      const s = { cmd, args: args as Record<string, unknown> };
      sent.push(s);
      if (cmd === "env.run") onRun?.("hello from the profile\n");
      return opts.reply?.(s) ?? { ok: true, result: {} };
    },
    close: () => undefined,
  };
  const ctx = {
    io: {
      say: (l = "") => void said.push(l),
      write: (t: string) => void said.push(t),
      ask: async () => "",
      askSecret: async () => opts.secret ?? "",
      confirm: async () => opts.yes ?? false,
    },
    env: opts.env ?? {},
    version: "0.0.0",
    link: async (t?: string) => (tokens.push(t), link),
    readStdin: async () => opts.stdin ?? "",
    cwd: "/work/tree",
  } as unknown as CliContext;
  return { ctx, said, sent, tokens };
}

describe("oasis env", () => {
  it("set reads the value from the hidden prompt, never from argv", async () => {
    const k = kit({ secret: "hidden-value-1" });
    expect(await runCli(["env", "set", "pebble", "MY_KEY"], k.ctx)).toBe(0);
    expect(k.sent).toEqual([{ cmd: "env.set", args: { workspace: "pebble", name: "MY_KEY", value: "hidden-value-1", by: "mac" } }]);
    expect(k.said.join("\n")).not.toContain("hidden-value-1");
  });

  it("set --stdin reads the value from stdin and trims the newline", async () => {
    const k = kit({ stdin: "piped-value-2\n" });
    expect(await runCli(["env", "set", "pebble", "MY_KEY", "--stdin"], k.ctx)).toBe(0);
    expect(k.sent[0]!.args.value).toBe("piped-value-2");
  });

  it("a production value asks again, and sends confirm only on a yes", async () => {
    const reply = (s: Sent) => (s.args.confirm ? { ok: true, result: {} } : { ok: false, error: "needs_confirm", result: { error: "needs_confirm" } });
    const no = kit({ secret: "v", reply, yes: false });
    expect(await runCli(["env", "set", "pebble", "K"], no.ctx)).toBe(1);
    expect(no.sent).toHaveLength(1);
    const yes = kit({ secret: "v", reply, yes: true });
    expect(await runCli(["env", "set", "pebble", "K"], yes.ctx)).toBe(0);
    expect(yes.sent.map((s) => s.args.confirm)).toEqual([undefined, true]);
  });

  it("approve looks up the hash from env.list", async () => {
    const reply = (s: Sent) =>
      s.cmd === "env.list" ? { ok: true, result: { vars: [], setup: [], profiles: [{ repo: "local/api", name: "dev", hash: "h1", approved: false, run: "x", needs: [], service: false }] } } : { ok: true, result: {} };
    const k = kit({ reply });
    expect(await runCli(["env", "approve", "pebble", "local/api", "dev"], k.ctx)).toBe(0);
    expect(k.sent[1]).toEqual({ cmd: "env.approve", args: { workspace: "pebble", repo: "local/api", kind: "profile", name: "dev", hash: "h1" } });
  });
});

describe("oasis run", () => {
  it("streams output, sends the caller's folder, and connects with the task token from the environment", async () => {
    const k = kit({ env: { OASIS_TASK_TOKEN: "ot_abc" }, reply: () => ({ ok: true, result: { ok: true, exit: 0 } }) });
    expect(await runCli(["run", "dev", "--repo", "local/api"], k.ctx)).toBe(0);
    expect(k.tokens).toEqual(["ot_abc"]);
    expect(k.sent[0]).toEqual({ cmd: "env.run", args: { profile: "dev", repo: "local/api", cwd: "/work/tree" } });
    expect(k.said).toContain("hello from the profile\n");
  });

  it("uses the device link on a terminal, passes --stop, and returns the profile's exit code", async () => {
    const k = kit({ reply: () => ({ ok: true, result: { ok: false, exit: 3 } }) });
    expect(await runCli(["run", "dev", "--stop"], k.ctx)).toBe(3);
    expect(k.tokens).toEqual([undefined]);
    expect(k.sent[0]!.args).toMatchObject({ profile: "dev", stop: true });
  });

  it("an empty task token fails: never the device link or local pairing", async () => {
    const k = kit({ env: { OASIS_TASK_TOKEN: "" } });
    expect(await runCli(["run", "dev"], k.ctx)).toBe(1);
    expect(k.tokens).toEqual([]);
    expect(k.sent).toEqual([]);
    expect(k.said.join("\n")).toContain("OASIS_TASK_TOKEN is set but empty");
  });

  it("prints the error when the daemon refuses", async () => {
    const k = kit({ reply: () => ({ ok: false, error: "profile dev is not approved" }) });
    expect(await runCli(["run", "dev"], k.ctx)).toBe(1);
    expect(k.said.join("\n")).toContain("not approved");
  });

  it("prints usage without a profile", async () => {
    const k = kit();
    expect(await runCli(["run"], k.ctx)).toBe(1);
    expect(k.said.join("\n")).toContain("usage: oasis run");
  });
});
