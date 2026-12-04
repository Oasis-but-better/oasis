// `oasis pair`: print the Tailscale deep link and its scannable QR code.

import { listDevices, revokeDevice } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import type { CliContext } from "./context.ts";
import { daemonRunning, portOf } from "./daemonctl.ts";
import { tailnetStep } from "./tailnetStep.ts";

function withStore<T>(ctx: CliContext, fn: (s: Store) => T): T {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export async function pairLink(ctx: CliContext): Promise<{ connectUrl?: string }> {
  const tail = await tailnetStep(ctx.runner, portOf(ctx));
  if (tail.ok && tail.connectUrl) {
    ctx.io.say(`Tailscale link: ${tail.connectUrl}`);
    if (tail.qr) {
      ctx.io.say("");
      for (const l of tail.qr) ctx.io.say(`  ${l}`);
    }
  } else {
    for (const l of tail.lines) ctx.io.say(l);
  }
  if (!daemonRunning(ctx)) ctx.io.say("The daemon is not running. Run: oasis start");
  return tail.connectUrl ? { connectUrl: tail.connectUrl } : {};
}

export function pairList(ctx: CliContext): void {
  const rows = withStore(ctx, listDevices);
  if (rows.length === 0) return ctx.io.say("No paired devices.");
  for (const r of rows) {
    ctx.io.say(`${r.hash.slice(0, 12)}  ${r.device}  paired ${r.created_at}${r.revoked_at ? `  revoked ${r.revoked_at}` : ""}`);
  }
}

export function pairRevoke(ctx: CliContext, id: string): { ok: boolean; message: string } {
  try {
    const hash = withStore(ctx, (s) => revokeDevice(s, id));
    return { ok: true, message: `revoked ${hash.slice(0, 12)}. A live connection ends when the app next reconnects or the daemon restarts.` };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
