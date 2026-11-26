import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { powerWarnings, pmsetValue, runReadiness, type ReadinessDeps } from "./readiness.ts";

const PMSET = (sleep: number, autorestart: number) => `System-wide power settings:\nCurrently in use:\n standby 1\n displaysleep 10\n sleep ${sleep}\n autorestart ${autorestart}\n`;
const TS_UP = JSON.stringify({ BackendState: "Running", Self: { HostName: "mac-mini", DNSName: "mac-mini.tail1.ts.net.", TailscaleIPs: ["100.64.0.2"], UserID: 1 }, User: { "1": { LoginName: "me@example.com" } } });

function runnerFor(pmset: string | undefined, tailscale: string | undefined): Runner {
  return {
    run: async (cmd, args): Promise<RunResult> => {
      if (cmd === "pmset") return pmset === undefined ? { code: 127, stdout: "", stderr: "", notFound: true } : { code: 0, stdout: pmset, stderr: "" };
      if (cmd.includes("ailscale")) return tailscale === undefined ? { code: 127, stdout: "", stderr: "", notFound: true } : { code: 0, stdout: tailscale, stderr: "" };
      throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
    },
  };
}
const deps = (over: Partial<ReadinessDeps> & { runner: Runner }): ReadinessDeps => ({
  awakeHeld: () => false, leadCredential: async () => ({ provider: "deepseek", present: true }), autostart: () => true, ...over,
});
const byId = (cs: Awaited<ReturnType<typeof runReadiness>>) => Object.fromEntries(cs.map((c) => [c.id, c]));

describe("readiness", () => {
  it("reads one pmset key, not displaysleep", () => {
    expect(pmsetValue(PMSET(1, 0), "sleep")).toBe(1);
    expect(pmsetValue(PMSET(1, 0), "autorestart")).toBe(0);
    expect(pmsetValue(" displaysleep 10\n", "sleep")).toBeUndefined();
  });

  it("all ok on a well set up Mac", async () => {
    const c = byId(await runReadiness(deps({ runner: runnerFor(PMSET(0, 1), TS_UP) })));
    expect(Object.values(c).map((x) => x.status)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(c.tailscale!.detail).toContain("mac-mini");
  });

  it("skills: ok when ~/.oasis/skills is linked, fail with the update hint when not", async () => {
    const r = runnerFor(PMSET(0, 1), TS_UP);
    expect(byId(await runReadiness(deps({ runner: r, skillsLinked: () => true }))).skills).toMatchObject({ status: "ok" });
    expect(byId(await runReadiness(deps({ runner: r, skillsLinked: () => false }))).skills).toMatchObject({ status: "fail", hint: "Run: oasis update" });
  });

  it("sleep warns with the hint unless held; held makes it ok", async () => {
    const r = runnerFor(PMSET(1, 1), TS_UP);
    const warn = byId(await runReadiness(deps({ runner: r })));
    expect(warn.sleep).toMatchObject({ status: "warn" });
    expect(warn.sleep!.hint).toContain("sudo pmset -a sleep 0");
    const held = byId(await runReadiness(deps({ runner: r, awakeHeld: () => true })));
    expect(held.sleep!.status).toBe("ok");
  });

  it("autorestart off warns with the hint", async () => {
    const c = byId(await runReadiness(deps({ runner: runnerFor(PMSET(0, 0), TS_UP) })));
    expect(c.autorestart).toMatchObject({ status: "warn", hint: "sudo pmset -a autorestart 1" });
  });

  it("fails on missing Tailscale and missing credential, warns without autostart; never prints a secret", async () => {
    const cs = await runReadiness(deps({ runner: runnerFor(PMSET(0, 1), undefined), leadCredential: async () => ({ provider: "deepseek", present: false }), autostart: () => false }));
    const c = byId(cs);
    expect(c.tailscale!.status).toBe("fail");
    expect(c.keychain).toMatchObject({ status: "fail", detail: "No deepseek API key" });
    expect(c.autostart).toMatchObject({ status: "warn", hint: "Run: oasis autostart on" });
  });

  it("unreadable pmset warns for both power checks", async () => {
    const c = byId(await runReadiness(deps({ runner: runnerFor(undefined, TS_UP) })));
    expect(c.sleep!.status).toBe("warn");
    expect(c.autorestart!.status).toBe("warn");
  });

  it("powerWarnings returns only the failing power checks", async () => {
    expect(await powerWarnings(runnerFor(PMSET(0, 1), undefined))).toEqual([]);
    const w = await powerWarnings(runnerFor(PMSET(1, 0), undefined));
    expect(w.map((x) => x.hint)).toEqual(["sudo pmset -a sleep 0, or set Keep awake to Always", "sudo pmset -a autorestart 1"]);
  });
  it("a vendor lead is ready when its CLI is signed in, and names the CLI when not", async () => {
    const up = byId(await runReadiness(deps({ runner: runnerFor(PMSET(0, 1), TS_UP), leadCredential: async () => ({ provider: "antigravity", vendor: "Antigravity", present: true }) })));
    expect(up.keychain).toMatchObject({ status: "ok", detail: "Antigravity signed in on this Mac" });
    const down = byId(await runReadiness(deps({ runner: runnerFor(PMSET(0, 1), TS_UP), leadCredential: async () => ({ provider: "antigravity", vendor: "Antigravity", present: false }) })));
    expect(down.keychain).toMatchObject({ status: "fail", hint: "Sign in to Antigravity on the Mac" });
  });

  it("a laptop without an autorestart key passes", async () => {
    const laptop = "System-wide power settings:\nCurrently in use:\n displaysleep 30\n sleep 1\n";
    const c = byId(await runReadiness(deps({ runner: runnerFor(laptop, TS_UP) })));
    expect(c.autorestart).toMatchObject({ status: "ok" });
  });
});
