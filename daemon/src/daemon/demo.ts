// Demo mode (`scripts/dev-daemon.sh run --demo`): no email address leaves the daemon. The Tailscale login is an email,
// so the wrapped tailnet reports a neutral label in its place.

import type { Tailnet } from "../server/tailnet.ts";

const LABEL = "Tailscale account";
const hide = (s: string): string => (s.includes("@") ? LABEL : s);

export function hideTailnetEmails(t: Tailnet): Tailnet {
  return {
    selfInfo: async () => {
      const s = await t.selfInfo();
      return s ? { ...s, ownerLogin: hide(s.ownerLogin) } : s;
    },
    whois: async (ip) => {
      const w = await t.whois(ip);
      return w ? { ...w, login: hide(w.login) } : w;
    },
    peers: () => t.peers(),
    identity: async () => {
      const i = await t.identity();
      return i ? { ...i, owner: { ...i.owner, login: hide(i.owner.login), name: hide(i.owner.name) } } : i;
    },
  };
}
