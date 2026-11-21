// Reads the TUI needs straight from the local store: paired devices.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CliContext } from "../cli/context.ts";
import { listDevices } from "../server/pairing.ts";
import { Store, type TokenRow } from "../store/index.ts";

export function listDeviceRows(ctx: CliContext): TokenRow[] {
  if (!existsSync(join(ctx.paths.data, "oasis.db"))) return [];
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return listDevices(store).filter((t) => t.device !== "terminal");
  } finally {
    store.close();
  }
}

/** Devices that can connect now: paired and not revoked, the terminal's own pairing excluded. */
export const activeDevices = (rows: readonly TokenRow[]): number => rows.filter((r) => r.revoked_at === null).length;
