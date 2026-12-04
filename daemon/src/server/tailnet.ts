// Tailnet identity: who this Mac is on Tailscale, who is calling, and which other Macs run Oasis.
// Tailnet IPs are authenticated by WireGuard, so `tailscale whois` on a remote IP cannot be forged.
// Every call goes through a Runner (args as an array, never a shell string), so tests inject a fake.

import { connect } from "node:net";
import type { Runner } from "../cli/runner.ts";

export const TAILSCALE_APP_BIN = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const CACHE_MS = 60_000;
const PROBE_MS = 800;

export interface TailnetSelf {
  ipv4: string | null;
  ownerLogin: string;
  hostName: string;
  dnsName: string;
  shortName: string;
  running: boolean;
}

export interface TailnetWho {
  login: string;
  /** Short MagicDNS name of the calling node. */
  node: string;
  /** The node's StableID: it survives a rename and a new IP. Missing only on a Tailscale too old to report it. */
  nodeId?: string;
}

export interface TailnetPeer {
  name: string;
  host: string;
  dns: string;
}

/** One node of the owner's tailnet. `dns` is the full MagicDNS name, for matching against `peers()`. */
export interface TailnetNode {
  id: string;
  name: string;
  os: string;
  online: boolean;
  last_seen?: string;
  self: boolean;
  dns: string;
}

export interface TailnetIdentity {
  owner: { login: string; name: string; avatar_url?: string };
  /** Self first, then the owner's other nodes by name. */
  nodes: TailnetNode[];
}

export interface Tailnet {
  /** Null when Tailscale is missing or its state cannot be read. */
  selfInfo(): Promise<TailnetSelf | null>;
  /** Cached per IP for 60 s. Null when the IP is not on the tailnet. */
  whois(ip: string): Promise<TailnetWho | null>;
  /** Other online Macs of the same user that accept a connection on the daemon port. Cached 60 s. */
  peers(): Promise<TailnetPeer[]>;
  /** The owner and every node of that owner. Cached 60 s. Null when Tailscale is missing or not running. */
  identity(): Promise<TailnetIdentity | null>;
}

interface StatusNode {
  UserID?: number;
  HostName?: string;
  DNSName?: string;
  TailscaleIPs?: string[];
  OS?: string;
  Online?: boolean;
  ID?: string;
  LastSeen?: string;
}

interface Status {
  BackendState?: string;
  Self?: StatusNode;
  Peer?: Record<string, StatusNode>;
  User?: Record<string, { LoginName?: string; DisplayName?: string; ProfilePicURL?: string }>;
}

const trimDot = (s: string | undefined) => (s ?? "").replace(/\.$/, "");
const firstLabel = (s: string) => s.split(".")[0] ?? s;
const v4 = (ips: string[] | undefined) => ips?.find((i) => !i.includes(":")) ?? null;

export function probePort(host: string, port: number, ms = PROBE_MS): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once("connect", () => done(true));
    s.once("error", () => done(false));
  });
}

export interface TailnetOptions {
  runner: Runner;
  port?: number;
  probe?: (host: string, port: number) => Promise<boolean>;
  now?: () => number;
}

export function createTailnet(o: TailnetOptions): Tailnet {
  const now = o.now ?? Date.now;
  const port = o.port ?? 7878;
  const probe = o.probe ?? ((h, p) => probePort(h, p));
  let bin: string | null = null;
  const whoCache = new Map<string, { at: number; v: TailnetWho | null }>();
  let peerCache: { at: number; v: TailnetPeer[] } | null = null;
  let peerRun: Promise<TailnetPeer[]> | null = null;
  let idCache: { at: number; v: TailnetIdentity | null } | null = null;
  let idRun: Promise<TailnetIdentity | null> | null = null;

  /** `tailscale` on PATH, else the app bundle's binary. */
  async function ts(args: string[]) {
    // Without a terminal (launchd), the app binary tries to start its GUI unless this is set. It then exits 0 with no JSON.
    const opts = { timeoutMs: 10_000, env: { ...process.env, TAILSCALE_BE_CLI: "1" } };
    if (bin) return o.runner.run(bin, args, opts);
    let r = await o.runner.run("tailscale", args, opts);
    if (r.notFound) {
      r = await o.runner.run(TAILSCALE_APP_BIN, args, opts);
      if (!r.notFound) bin = TAILSCALE_APP_BIN;
    } else bin = "tailscale";
    return r;
  }

  async function status(): Promise<Status | null> {
    const r = await ts(["status", "--json"]);
    if (r.code !== 0 && r.stdout.trim() === "") return null;
    try {
      return JSON.parse(r.stdout) as Status;
    } catch {
      return null;
    }
  }

  const selfOf = (st: Status): TailnetSelf | null => {
    const s = st.Self;
    if (!s) return null;
    const dnsName = trimDot(s.DNSName);
    const hostName = s.HostName ?? "";
    return {
      ipv4: v4(s.TailscaleIPs),
      ownerLogin: st.User?.[String(s.UserID)]?.LoginName ?? "",
      hostName,
      dnsName,
      shortName: dnsName ? firstLabel(dnsName) : hostName.toLowerCase(),
      running: st.BackendState === "Running",
    };
  };

  async function loadIdentity(): Promise<TailnetIdentity | null> {
    const st = await status();
    const self = st?.Self;
    if (!st || st.BackendState !== "Running" || !self) return null;
    const user = st.User?.[String(self.UserID)];
    const login = user?.LoginName ?? "";
    if (!login) return null;
    const node = (n: StatusNode, isSelf: boolean): TailnetNode => {
      const dns = trimDot(n.DNSName);
      const seen = n.LastSeen && !n.LastSeen.startsWith("0001-") ? n.LastSeen : undefined;
      return {
        id: n.ID || dns,
        name: n.HostName || firstLabel(dns),
        os: n.OS ?? "",
        online: isSelf || n.Online === true,
        ...(seen ? { last_seen: seen } : {}),
        self: isSelf,
        dns,
      };
    };
    const others = Object.values(st.Peer ?? {})
      .filter((p) => p.UserID === self.UserID)
      .map((p) => node(p, false))
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      owner: { login, name: user?.DisplayName || login, ...(user?.ProfilePicURL ? { avatar_url: user.ProfilePicURL } : {}) },
      nodes: [node(self, true), ...others],
    };
  }

  async function loadPeers(): Promise<TailnetPeer[]> {
    const st = await status();
    if (!st || st.BackendState !== "Running" || !st.Self) return [];
    const found: TailnetPeer[] = [];
    await Promise.all(
      Object.values(st.Peer ?? {}).map(async (p) => {
        const ip = v4(p.TailscaleIPs);
        if (p.OS !== "macOS" || p.Online !== true || p.UserID !== st.Self!.UserID || !ip) return;
        if (!(await probe(ip, port))) return;
        const dns = trimDot(p.DNSName);
        found.push({ name: p.HostName ?? firstLabel(dns), host: firstLabel(dns), dns });
      }),
    );
    return found.sort((a, b) => a.host.localeCompare(b.host));
  }

  return {
    async selfInfo() {
      const st = await status();
      return st ? selfOf(st) : null;
    },
    async whois(ip) {
      const hit = whoCache.get(ip);
      if (hit && now() - hit.at < CACHE_MS) return hit.v;
      let v: TailnetWho | null = null;
      const r = await ts(["whois", "--json", ip]);
      if (r.code === 0) {
        try {
          const j = JSON.parse(r.stdout) as { Node?: { Name?: string; StableID?: string }; UserProfile?: { LoginName?: string } };
          const login = j.UserProfile?.LoginName;
          const name = trimDot(j.Node?.Name);
          const id = j.Node?.StableID;
          if (login && name) v = { login, node: firstLabel(name), ...(typeof id === "string" && id !== "" ? { nodeId: id } : {}) };
        } catch {
          v = null;
        }
      }
      // Failures are cached too, so a flood of bad connects does not spawn a process each.
      whoCache.set(ip, { at: now(), v });
      return v;
    },
    async peers() {
      if (peerCache && now() - peerCache.at < CACHE_MS) return peerCache.v;
      peerRun ??= loadPeers()
        .then((v) => {
          peerCache = { at: now(), v };
          return v;
        })
        .finally(() => {
          peerRun = null;
        });
      return peerCache ? peerCache.v : peerRun;
    },
    async identity() {
      if (idCache && now() - idCache.at < CACHE_MS) return idCache.v;
      idRun ??= loadIdentity()
        .then((v) => {
          idCache = { at: now(), v };
          return v;
        })
        .finally(() => {
          idRun = null;
        });
      return idRun;
    },
  };
}
