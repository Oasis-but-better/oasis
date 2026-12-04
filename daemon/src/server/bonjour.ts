// Bonjour: the daemon announces itself as `_oasis._tcp` on the Mac's local networks, so the app can list the Macs
// that run Oasis instead of asking for a name. The record only points the way: its TXT carries the Mac's tailnet
// name, and the app connects over Tailscale as before. Nothing is served on the local network.
// `dns-sd -R` (built into macOS) holds the registration while it runs; the daemon stops it on exit.

import { spawn, type ChildProcess } from "node:child_process";
import type { Tailnet } from "./tailnet.ts";

export const BONJOUR_TYPE = "_oasis._tcp";
const RETRY_MS = 60_000;

export interface BonjourRecord {
  /** Shown in the app's list: the Mac's name as Tailscale shows it ("MacBook Pro"). */
  name: string;
  port: number;
  /** The machine id the snapshot carries, so the app hides a Mac it already has. */
  id: string;
  /** Short MagicDNS name (`macbook-pro`) and the full one (`macbook-pro.tail1234.ts.net`). */
  host: string;
  dns: string;
}

/** `dns-sd -R` arguments for a record. Each TXT entry is one argv word (no shell). */
export function registerArgs(r: BonjourRecord): string[] {
  return ["-R", r.name, BONJOUR_TYPE, "local", String(r.port), "v=1", `id=${r.id}`, `host=${r.host}`, `dns=${r.dns}`, `port=${r.port}`];
}

export type Spawner = (cmd: string, args: string[]) => Pick<ChildProcess, "kill" | "once">;

const realSpawn: Spawner = (cmd, args) => spawn(cmd, args, { stdio: "ignore" });

/**
 * Announce this daemon once Tailscale knows the Mac's name; until then, try again every minute. Returns a stop
 * function. A `dns-sd` that exits on its own is started again after the same wait.
 */
export function advertise(o: { tailnet: Tailnet; port: number; id: string; spawn?: Spawner; setTimer?: (f: () => void, ms: number) => { unref?(): void } & object; clearTimer?: (t: object) => void }): () => void {
  const run = o.spawn ?? realSpawn;
  const setTimer = o.setTimer ?? ((f, ms) => setTimeout(f, ms));
  const clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  let child: Pick<ChildProcess, "kill" | "once"> | undefined;
  let timer: object | undefined;
  let stopped = false;

  const later = () => {
    if (stopped) return;
    const t = setTimer(() => void start(), RETRY_MS);
    t.unref?.();
    timer = t;
  };

  async function start(): Promise<void> {
    timer = undefined;
    if (stopped) return;
    const self = await o.tailnet.selfInfo().catch(() => null);
    if (stopped) return;
    if (!self?.running || !self.dnsName) return later();
    const c = run("dns-sd", registerArgs({ name: self.hostName || self.shortName, port: o.port, id: o.id, host: self.shortName, dns: self.dnsName }));
    child = c;
    c.once("exit", () => {
      if (child === c) child = undefined;
      later();
    });
    c.once("error", () => undefined);
  }

  void start();
  return () => {
    stopped = true;
    if (timer) clearTimer(timer);
    child?.kill();
    child = undefined;
  };
}
