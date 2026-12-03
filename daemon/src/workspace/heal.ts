// Self-healing at daemon start: a managed workspace whose stored folder is gone (the Workspace Home moved)
// is re-pointed to `<home>/<old folder name>` or `<home>/<id>` when that directory exists.

import { statSync } from "node:fs";
import { basename, join, sep } from "node:path";
import type { Workspace } from "../contract/index.ts";
import type { Bus } from "../core/index.ts";
import type { Store } from "../store/index.ts";
import { repoKey } from "./handlers.ts";

const isDir = (p: string): boolean => {
  try { return statSync(p).isDirectory(); } catch { return false; }
};

/** Returns the ids of the healed workspaces. Unmanaged workspaces and existing folders are never touched. */
export function healMovedWorkspaces(store: Store, bus: Bus, home: string, log: (line: string) => void = console.log): string[] {
  const healed: string[] = [];
  for (const ws of store.list<Workspace>("workspaces")) {
    if (!ws.managed || isDir(ws.folder)) continue;
    const next = [join(home, basename(ws.folder)), join(home, ws.id)].find(isDir);
    if (!next || next === ws.folder) continue;
    const old = ws.folder;
    const move = (p: string): string => (p === old ? next : p.startsWith(old + sep) ? next + p.slice(old.length) : p);
    const fixed: Workspace = { ...ws, folder: next, repos: ws.repos.map((r) => ({ ...r, path: move(r.path) })) };
    store.transaction((tx) => {
      tx.upsert("workspaces", ws.id, fixed, ws.id);
      for (const r of fixed.repos) tx.upsert("repos", repoKey(ws.id, r.id), r, ws.id);
      tx.afterCommit(() => bus.emit("state", { entity: "workspace", id: ws.id, value: fixed }));
    });
    log(`healed workspace ${ws.id}: ${old} -> ${next}`);
    healed.push(ws.id);
  }
  return healed;
}
