// `oasis pair`: write a 6-digit code into the store (hashed); the daemon checks it when the app connects.

import { createPairCode, listDevices, revokeDevice } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import type { CliContext } from "./context.ts";
import { daemonRunning } from "./daemonctl.ts";

function withStore<T>(ctx: CliContext, fn: (s: Store) => T): T {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

export function pairCode(ctx: CliContext): { code: string; expiresAt: string } {
  const out = withStore(ctx, (s) => createPairCode(s, { clock: ctx.clock }));
  ctx.io.say(`Pairing code: ${out.code}`);
  ctx.io.say(`Valid 5 minutes, one use. Type it in the Oasis app.`);
  if (!daemonRunning(ctx)) ctx.io.say("The daemon is not running. Run: oasis start");
  return out;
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
