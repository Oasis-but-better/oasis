// The terminal pairs itself as a local device. It writes a pair code into the store (as `oasis pair` does),
// sends it over the loopback socket, and keeps the token in `~/.oasis/tui-token` (mode 0600).

import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CliContext } from "../cli/context.ts";
import { portOf } from "../cli/daemonctl.ts";
import { createPairCode } from "../server/pairing.ts";
import { Store } from "../store/index.ts";
import { DaemonClient, pairWithCode } from "./client.ts";

export const tokenFile = (ctx: CliContext): string => join(ctx.paths.root, "tui-token");
export const daemonUrl = (ctx: CliContext): string => `ws://127.0.0.1:${portOf(ctx)}`;

function readToken(ctx: CliContext): string | undefined {
  try {
    const t = readFileSync(tokenFile(ctx), "utf8").trim();
    return t === "" ? undefined : t;
  } catch {
    return undefined;
  }
}

export function writeToken(ctx: CliContext, token: string): void {
  const file = tokenFile(ctx);
  writeFileSync(file, token + "\n", { mode: 0o600 });
  chmodSync(file, 0o600); // the mode above applies only to a new file
}

/** A fresh 6-digit pair code, written to the local store. */
export function mintCode(ctx: CliContext): string {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return createPairCode(store, { clock: ctx.clock }).code;
  } finally {
    store.close();
  }
}

/** Connect with the stored token; pair first when there is none or the daemon no longer knows it. Retries while the daemon starts. */
export async function connectLocal(ctx: CliContext, waitMs = 6000): Promise<DaemonClient> {
  const url = daemonUrl(ctx);
  const open = async (token: string) => {
    const c = new DaemonClient({ url, token, appVersion: ctx.version });
    await c.connect();
    return c;
  };
  let lastError: Error = new Error("daemon not reachable");
  for (let waited = 0; waited <= waitMs; waited += 300) {
    try {
      const token = readToken(ctx);
      if (token) {
        try {
          return await open(token);
        } catch (e) {
          if ((e as Error).message !== "unpaired") throw e;
        }
      }
      const fresh = await pairWithCode(url, mintCode(ctx), "terminal");
      writeToken(ctx, fresh);
      return await open(fresh);
    } catch (e) {
      lastError = e as Error;
      await ctx.sleep(300);
    }
  }
  throw new Error(`could not connect to the daemon at ${url}: ${lastError.message}`);
}
