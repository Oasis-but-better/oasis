// Antigravity on the general ACP driver (acp.ts): `agy acp`, recorded 2026-11-21 (agy 1.5.14). This file keeps what
// is Antigravity's own: the quota read (`agy -p "/usage" --output-format json`) and the adapter that wires the two.
//
// Settled while building:
//  - No context-limit flag or setting exists (`agy --help`, `agy acp --help`): the daemon's limit is ignored here.
//  - Modes from `session/new` (recorded): default, accept-edits, auto, plan. See ACP_AGENTS.antigravity.

import { tmpdir } from "node:os";
import type { PlanLimit } from "../contract/index.ts";
import { ACP_AGENTS, AcpRuntime } from "./acp.ts";
import { runToEnd } from "./process.ts";
import { RuntimeAdapter } from "./runtime.ts";
import type { AdapterDeps } from "./types.ts";

export { AcpMapper, agyAddDirs, agyResultSummary } from "./acp.ts";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === "object" ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

// ---- Quota ----

/** `agy -p "/usage" --output-format json` → PlanLimit for the "Gemini Models" group only (the app shows no third-party group).
 *  `/usage` reports no plan name, so `plan` stays unset. */
export function parseAgyUsage(text: string, readAt: Date): PlanLimit[] {
  let doc: Json | null = null;
  try {
    doc = obj(JSON.parse(text));
  } catch {
    for (const line of text.split("\n").reverse()) {
      try {
        doc = obj(JSON.parse(line));
        if (doc.command) break;
      } catch {
        /* next */
      }
    }
  }
  const groups = obj(obj(doc?.command).data).groups;
  if (!Array.isArray(groups)) return [];
  const out: PlanLimit[] = [];
  for (const g of groups) {
    const gg = obj(g);
    if (!/^gemini/i.test(str(gg.name) || str(gg.id))) continue;
    const windows: PlanLimit["windows"] = [];
    for (const b of Array.isArray(gg.buckets) ? gg.buckets : []) {
      const bb = obj(b);
      if (typeof bb.remaining_fraction !== "number") continue;
      const reset = bb.reset_time;
      const iso = typeof reset === "number" ? new Date(reset * (reset < 1e12 ? 1000 : 1)).toISOString() : str(reset);
      windows.push({ window: str(bb.window) || str(bb.id), used: Math.min(1, Math.max(0, 1 - bb.remaining_fraction)), resets_at: iso });
    }
    if (windows.length > 0) out.push({ provider: "antigravity", group: str(gg.name) || str(gg.id) || undefined, windows, read_at: readAt.toISOString() });
  }
  return out;
}

// ---- Adapter ----

/** Reads Antigravity's plan windows with `agy -p /usage` (no model call). */
export function agyLimitReader(deps: Pick<AdapterDeps, "run" | "bin" | "prefixArgs" | "clock">): () => Promise<PlanLimit[]> {
  return async () => {
    const now = (deps.clock ?? { now: () => new Date() }).now();
    try {
      const r = await runToEnd(deps.run, {
        cmd: deps.bin ?? "agy", args: [...(deps.prefixArgs ?? []), "-p", "/usage", "--output-format", "json"], cwd: tmpdir(),
      });
      return parseAgyUsage(r.output, now);
    } catch {
      return [];
    }
  };
}

/** Antigravity workers: the ACP runtime with Antigravity's table entry and quota reader. */
export class AntigravityAdapter extends RuntimeAdapter {
  constructor(deps: AdapterDeps) {
    super(
      new AcpRuntime(
        ACP_AGENTS.antigravity,
        { run: deps.run, ...(deps.bin ? { bin: deps.bin } : {}), ...(deps.prefixArgs ? { prefixArgs: deps.prefixArgs } : {}), ...(deps.putBlob ? { putBlob: deps.putBlob } : {}) },
        agyLimitReader(deps),
      ),
      deps,
    );
  }
}
