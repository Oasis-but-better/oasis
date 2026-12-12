// Machine-level host serving settings (`serve_claude`, `serve_agy`) and one-time migration from per-workspace `hosts`.

import { randomUUID } from "node:crypto";
import type { Settings, Workspace } from "../contract/index.ts";
import { SETTINGS_ID } from "../github/handlers.ts";
import type { Store } from "../store/index.ts";
import type { HostServing } from "./hostsControl.ts";

/**
 * Migrate per-workspace `hosts.{claude,agy}` on active workspaces to machine-level `serve_claude`/`serve_agy`
 * once, deterministically. Any active workspace with `hosts.claude` (or `hosts.agy`) true starts the
 * corresponding machine switch ON.
 */
export function migrateHostSettings(store: Store): HostServing {
  const cur = store.get<Partial<Settings>>("settings", SETTINGS_ID) ?? {};
  if (cur.serve_claude !== undefined && cur.serve_agy !== undefined) {
    return { claude: cur.serve_claude === true, agy: cur.serve_agy === true };
  }
  const workspaces = store.list<Workspace>("workspaces");
  const serve_claude = cur.serve_claude ?? workspaces.some((w) => !w.archived && w.hosts?.claude === true);
  const serve_agy = cur.serve_agy ?? workspaces.some((w) => !w.archived && w.hosts?.agy === true);
  const next: Partial<Settings> = { ...cur, serve_claude, serve_agy };
  store.runCommand(randomUUID(), (tx) => {
    tx.upsert("settings", SETTINGS_ID, next);
  });
  return { claude: serve_claude === true, agy: serve_agy === true };
}

export function readHostServing(store: Pick<Store, "get">): HostServing {
  const cur = store.get<Partial<Settings>>("settings", SETTINGS_ID);
  return {
    claude: cur?.serve_claude === true,
    agy: cur?.serve_agy === true,
  };
}
