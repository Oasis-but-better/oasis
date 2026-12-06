// A made-up tailnet for demo mode (`scripts/dev-daemon.sh run --demo`): no real name, login or device leaves the daemon.

import type { Tailnet } from "../server/tailnet.ts";

export function demoTailnet(): Tailnet {
  const self = { ipv4: null, ownerLogin: "alex", hostName: "Mac mini", dnsName: "mac-mini.demo.ts.net.", shortName: "mac-mini", running: true };
  return {
    selfInfo: async () => self,
    whois: async () => null,
    peers: async () => [],
    identity: async () => ({
      owner: { login: "alex", name: "Alex Rivera" },
      nodes: [
        { id: "n1", name: "Mac mini", os: "macOS", online: true, self: true, dns: "mac-mini.demo.ts.net" },
        { id: "n2", name: "Alex's iPhone", os: "iOS", online: true, self: false, dns: "alexs-iphone.demo.ts.net" },
        { id: "n3", name: "MacBook Air", os: "macOS", online: false, last_seen: new Date(Date.now() - 2 * 86_400_000).toISOString(), self: false, dns: "macbook-air.demo.ts.net" },
      ],
    }),
  };
}
