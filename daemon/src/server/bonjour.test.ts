import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import { advertise, registerArgs } from "./bonjour.ts";
import type { Tailnet, TailnetSelf } from "./tailnet.ts";

const self: TailnetSelf = { ipv4: "100.1.2.3", ownerLogin: "me", hostName: "MacBook Pro", dnsName: "macbook-pro.tail1.ts.net", shortName: "macbook-pro", running: true };
const tailnet = (s: TailnetSelf | null): Tailnet => ({ selfInfo: async () => s, whois: async () => null, peers: async () => [], identity: async () => null });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("bonjour", () => {
  it("registers _oasis._tcp with the tailnet name in TXT, one argv word each", () => {
    expect(registerArgs({ name: "MacBook Pro", port: 7878, id: "macbook-pro", host: "macbook-pro", dns: "macbook-pro.tail1.ts.net" })).toEqual([
      "-R", "MacBook Pro", "_oasis._tcp", "local", "7878", "v=1", "id=macbook-pro", "host=macbook-pro", "dns=macbook-pro.tail1.ts.net", "port=7878",
    ]);
  });

  it("waits for Tailscale, then announces; stop kills dns-sd", async () => {
    let current: TailnetSelf | null = null;
    const timers: (() => void)[] = [];
    const runs: string[][] = [];
    const kids: (EventEmitter & { killed: boolean; kill(): boolean })[] = [];
    const stop = advertise({
      tailnet: { ...tailnet(null), selfInfo: async () => current }, port: 7878, id: "macbook-pro",
      spawn: (_cmd, args) => {
        runs.push(args);
        const k = Object.assign(new EventEmitter(), { killed: false, kill() { k.killed = true; return true; } });
        kids.push(k);
        return k as never;
      },
      setTimer: (f) => (timers.push(f), {}), clearTimer: () => undefined,
    });
    await tick();
    expect(runs).toHaveLength(0);
    current = self;
    timers.shift()!();
    await tick();
    expect(runs[0]).toContain("dns=macbook-pro.tail1.ts.net");
    stop();
    expect(kids[0]!.killed).toBe(true);
  });
});
