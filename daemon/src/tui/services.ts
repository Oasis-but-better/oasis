// What the terminal screens need from outside: CliContext, daemon connection, interactive shell runner, and exit.

import { spawnSync } from "node:child_process";
import { createContext, useContext, useEffect, useState } from "react";
import type { CliContext } from "../cli/context.ts";
import { daemonRunning, startDaemon } from "../cli/daemonctl.ts";
import type { DaemonClient } from "./client.ts";
import { connectLocal } from "./localPair.ts";

export interface Services {
  ctx: CliContext;
  connect(): Promise<DaemonClient>;
  runInteractive?(cmd: string, args: string[]): Promise<{ ok: boolean; message: string }>;
  exit(): void;
}

export const ServicesContext = createContext<Services | undefined>(undefined);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error("no services");
  return s;
}

export function realServices(ctx: CliContext, exit: () => void): Services {
  let client: DaemonClient | undefined;
  return {
    ctx,
    async connect() {
      if (client && !client.closed) return client;
      if (!daemonRunning(ctx)) {
        const r = await startDaemon(ctx);
        if (!r.ok) throw new Error(`the daemon did not start: ${r.message}`);
      }
      return (client = await connectLocal(ctx));
    },
    async runInteractive(cmd, args) {
      const wasRaw = process.stdin.isTTY && (process.stdin as { isRaw?: boolean }).isRaw;
      if (wasRaw) process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
      const res = spawnSync(cmd, args, { stdio: "inherit", env: ctx.env });
      process.stdout.write("\n");
      process.stdin.resume();
      if (wasRaw) process.stdin.setRawMode(true);
      if (res.error) return { ok: false, message: res.error.message };
      return res.status === 0
        ? { ok: true, message: `${cmd} finished` }
        : { ok: false, message: `${cmd} exited ${res.status ?? 1}` };
    },
    exit,
  };
}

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
