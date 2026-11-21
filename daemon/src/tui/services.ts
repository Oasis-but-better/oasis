// What the screens need from outside: the pi-ai registry, key status, the daemon connection, fetch, the browser.
// Tests pass fakes; `realServices` wires the real ones.

import { createContext, useContext, useEffect, useState } from "react";
import type { CliContext } from "../cli/context.ts";
import { daemonRunning, startDaemon } from "../cli/daemonctl.ts";
import { keychainCredentialStore, keychainKeySource, piAiCatalog } from "../daemon/index.ts";
import type { KeySource } from "../daemon/index.ts";
import type { DaemonClient } from "./client.ts";
import { connectLocal } from "./localPair.ts";
import type { Registry } from "./registry.ts";
import type { AuthModels } from "./signin.ts";

export interface Services {
  ctx: CliContext;
  models: Registry & AuthModels & { logout(provider: string): Promise<void> };
  /** Key status only: the UI never reads a key value. */
  keys: Pick<KeySource, "has">;
  fetch: typeof globalThis.fetch;
  openUrl(url: string): void;
  /** Starts the daemon when it is down, then connects (cached while the socket is open). */
  connect(): Promise<DaemonClient>;
  /** Called when the user quits. */
  exit(): void;
}

export const ServicesContext = createContext<Services | undefined>(undefined);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error("no services");
  return s;
}

export function realServices(ctx: CliContext, exit: () => void): Services {
  const keys = keychainKeySource(ctx.runner);
  const models = piAiCatalog(keychainCredentialStore(keys));
  let client: DaemonClient | undefined;
  return {
    ctx,
    models,
    keys,
    fetch: globalThis.fetch,
    openUrl(url) {
      // Only web URLs, and the argument list keeps the URL one argument (no shell).
      if (/^https?:\/\//i.test(url)) void ctx.runner.run("open", [url]);
    },
    async connect() {
      if (client && !client.closed) return client;
      if (!daemonRunning(ctx)) {
        const r = await startDaemon(ctx);
        if (!r.ok) throw new Error(`the daemon did not start: ${r.message}`);
      }
      return (client = await connectLocal(ctx));
    },
    exit,
  };
}

/** The daemon connection for a screen: `connecting`, then the client, or an error. Re-renders on every change. */
export function useDaemon(): { client: DaemonClient | undefined; error: string | undefined; rev: number } {
  const svc = useServices();
  const [client, setClient] = useState<DaemonClient>();
  const [error, setError] = useState<string>();
  const [rev, setRev] = useState(0);
  useEffect(() => {
    let off: (() => void) | undefined;
    let dead = false;
    svc.connect().then(
      (c) => {
        if (dead) return;
        setClient(c);
        setRev(c.state.rev);
        off = c.subscribe(() => setRev((r) => r + 1));
      },
      (e: Error) => !dead && setError(e.message),
    );
    return () => {
      dead = true;
      off?.();
    };
  }, [svc]);
  return { client, error, rev };
}
