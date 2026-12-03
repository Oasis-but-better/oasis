import { describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { createTailnet, TAILSCALE_APP_BIN } from "./tailnet.ts";

const ok = (o: unknown): RunResult => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
const STATUS = {
  BackendState: "Running",
  Self: { UserID: 1, HostName: "Mac-mini", DNSName: "mac-mini.tail1.ts.net.", TailscaleIPs: ["100.1.1.1", "fd7a::1"], OS: "macOS", Online: true },
  User: { "1": { LoginName: "me@example.com" }, "2": { LoginName: "you@example.com" } },
  Peer: {
    a: { UserID: 1, HostName: "MacBook Pro", DNSName: "macbook-pro.tail1.ts.net.", TailscaleIPs: ["100.1.1.2"], OS: "macOS", Online: true },
    b: { UserID: 1, HostName: "iPhone", DNSName: "iphone.tail1.ts.net.", TailscaleIPs: ["100.1.1.3"], OS: "iOS", Online: true },
    c: { UserID: 2, HostName: "Their Mac", DNSName: "their-mac.tail1.ts.net.", TailscaleIPs: ["100.1.1.4"], OS: "macOS", Online: true },
    d: { UserID: 1, HostName: "Old Mac", DNSName: "old-mac.tail1.ts.net.", TailscaleIPs: ["100.1.1.5"], OS: "macOS", Online: false },
    e: { UserID: 1, HostName: "Closed Mac", DNSName: "closed-mac.tail1.ts.net.", TailscaleIPs: ["100.1.1.6"], OS: "macOS", Online: true },
  },
};

function runner(calls: string[][], onWhois?: () => RunResult): Runner {
  return {
    async run(cmd, args) {
      calls.push([cmd, ...args]);
      if (args[0] === "status") return ok(STATUS);
      if (args[0] === "whois") return onWhois ? onWhois() : ok({ Node: { Name: "iphone-17.tail1.ts.net.", StableID: "nPhone1CNTRL" }, UserProfile: { LoginName: "me@example.com" } });
      return { code: 1, stdout: "", stderr: "" };
    },
  };
}

describe("tailnet", () => {
  it("reads this Mac from status", async () => {
    const t = createTailnet({ runner: runner([]) });
    expect(await t.selfInfo()).toEqual({
      ipv4: "100.1.1.1", ownerLogin: "me@example.com", hostName: "Mac-mini", dnsName: "mac-mini.tail1.ts.net", shortName: "mac-mini", running: true,
    });
  });

  it("whois passes the IP as one argument and caches 60 s", async () => {
    const calls: string[][] = [];
    let t0 = 0;
    const t = createTailnet({ runner: runner(calls), now: () => t0 });
    expect(await t.whois("100.9.9.9; rm -rf /")).toEqual({ login: "me@example.com", node: "iphone-17", nodeId: "nPhone1CNTRL" });
    await t.whois("100.9.9.9; rm -rf /");
    expect(calls.filter((c) => c[1] === "whois")).toEqual([["tailscale", "whois", "--json", "100.9.9.9; rm -rf /"]]);
    t0 = 61_000;
    await t.whois("100.9.9.9; rm -rf /");
    expect(calls.filter((c) => c[1] === "whois")).toHaveLength(2);
  });

  it("whois gives null on failure", async () => {
    const t = createTailnet({ runner: runner([], () => ({ code: 1, stdout: "", stderr: "no" })) });
    expect(await t.whois("100.1.1.9")).toBeNull();
  });

  it("falls back to the Tailscale app binary", async () => {
    const calls: string[][] = [];
    const r: Runner = {
      async run(cmd, args) {
        calls.push([cmd, ...args]);
        return cmd === "tailscale" ? { code: 127, stdout: "", stderr: "", notFound: true } : ok(STATUS);
      },
    };
    const t = createTailnet({ runner: r });
    expect((await t.selfInfo())?.shortName).toBe("mac-mini");
    await t.selfInfo();
    expect(calls.map((c) => c[0])).toEqual(["tailscale", TAILSCALE_APP_BIN, TAILSCALE_APP_BIN]);
  });

  it("asks the Tailscale app binary to act as the CLI (launchd has no terminal)", async () => {
    const envs: (string | undefined)[] = [];
    const t = createTailnet({
      runner: {
        async run(cmd, _args, opts) {
          if (cmd === "tailscale") return { code: 127, stdout: "", stderr: "", notFound: true };
          envs.push(opts?.env?.TAILSCALE_BE_CLI);
          return opts?.env?.TAILSCALE_BE_CLI === "1" ? ok(STATUS) : { code: 0, stdout: "The Tailscale GUI failed to start", stderr: "" };
        },
      },
    });
    expect((await t.selfInfo())?.ipv4).toBe("100.1.1.1");
    expect(envs).toEqual(["1"]);
  });

  it("peers: same user, macOS, online, and port open", async () => {
    const probed: string[] = [];
    const t = createTailnet({ runner: runner([]), probe: async (h) => (probed.push(h), h !== "100.1.1.6") });
    expect(await t.peers()).toEqual([{ name: "MacBook Pro", host: "macbook-pro", dns: "macbook-pro.tail1.ts.net" }]);
    expect(probed.sort()).toEqual(["100.1.1.2", "100.1.1.6"]);
    await t.peers();
    expect(probed).toHaveLength(2);
  });
});
