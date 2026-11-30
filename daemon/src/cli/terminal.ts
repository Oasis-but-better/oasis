// `oasis terminal`: phone terminal access on this Mac. Writes the local store directly: no socket command can do
// this. The running daemon reads the store on every check and ends live sessions within a second.

import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Store, type TerminalNodeRow } from "../store/index.ts";
import type { CliContext } from "./context.ts";

export interface TerminalAccess {
  enabled: boolean;
  nodes: TerminalNodeRow[];
}

type Out = { ok: boolean; message: string };

/** No store yet: the Mac is not set up, and opening one would create it. */
const hasStore = (ctx: CliContext) => existsSync(join(ctx.paths.data, "oasis.db"));
const NOT_SET_UP: Out = { ok: false, message: "This Mac is not set up. Run: oasis setup" };

function withStore<T>(ctx: CliContext, fn: (s: Store) => T): T {
  const store = new Store({ dataDir: ctx.paths.data, clock: ctx.clock });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

/** The change goes to the daemon log even when the daemon does not run. */
function audit(ctx: CliContext, line: string): void {
  mkdirSync(ctx.paths.logs, { recursive: true });
  appendFileSync(join(ctx.paths.logs, "daemon.log"), `${ctx.clock.now().toISOString()} terminal: ${line}\n`);
}

export function terminalAccess(ctx: CliContext): TerminalAccess {
  if (!hasStore(ctx)) return { enabled: false, nodes: [] };
  return withStore(ctx, (s) => ({ enabled: s.terminalEnabled(), nodes: s.listTerminalNodes() }));
}

export function setTerminal(ctx: CliContext, on: boolean): Out {
  if (!hasStore(ctx)) return NOT_SET_UP;
  withStore(ctx, (s) => s.setTerminalEnabled(on));
  audit(ctx, on ? "on" : "off");
  return { ok: true, message: on ? "Terminal on. Each iPhone still needs your approval." : "Terminal off. Open terminals end now." };
}

/** `who` is a full node ID, or a name only one device has. */
export function decideTerminal(ctx: CliContext, who: string, status: "approved" | "revoked"): Out {
  if (!hasStore(ctx)) return NOT_SET_UP;
  return withStore(ctx, (s) => {
    const nodes = s.listTerminalNodes();
    const hits = nodes.filter((n) => n.node === who);
    if (hits.length === 0) hits.push(...nodes.filter((n) => n.name === who));
    if (hits.length === 0) return { ok: false, message: `No device ${who} asked for a terminal. Run: oasis terminal list` };
    if (hits.length > 1) return { ok: false, message: `More than one device is named ${who}. Use its ID: oasis terminal list` };
    const n = hits[0]!;
    s.decideTerminalNode(n.node, status);
    audit(ctx, `${status === "approved" ? "approve" : "revoke"} node=${n.node} name=${JSON.stringify(n.name)}`);
    return { ok: true, message: `${status === "approved" ? "Approved" : "Revoked"} ${n.name} (${n.node}).` };
  });
}

export const TERMINAL_USAGE = "usage: oasis terminal on | off | list | approve <device> | revoke <device>";

export function runTerminal(ctx: CliContext, sub: string | undefined, device: string | undefined): number {
  const report = (r: Out) => (ctx.io.say(r.message), r.ok ? 0 : 1);
  // Giving access needs a person at a terminal. Taking it away does not.
  const interactive = () => {
    if (ctx.tui) return true;
    ctx.io.say(`Run this in a terminal on this Mac: oasis terminal ${sub}`);
    return false;
  };
  switch (sub) {
    case "on":
      return interactive() ? report(setTerminal(ctx, true)) : 1;
    case "off":
      return report(setTerminal(ctx, false));
    case "approve":
      if (device) return interactive() ? report(decideTerminal(ctx, device, "approved")) : 1;
      break;
    case "revoke":
      if (device) return report(decideTerminal(ctx, device, "revoked"));
      break;
    case "list": {
      const a = terminalAccess(ctx);
      ctx.io.say(`Terminal: ${a.enabled ? "on" : "off"}`);
      if (a.nodes.length === 0) ctx.io.say("No device asked for a terminal.");
      for (const n of a.nodes) ctx.io.say(`${n.status.padEnd(9)} ${n.name}  ${n.node}  asked ${n.requested_at}`);
      return 0;
    }
  }
  ctx.io.say(TERMINAL_USAGE);
  return 1;
}
