// Env counts per repo for the `workspace` frame: kept in memory, never stored. A change emits a `workspace` frame.

import type { RepoEnvSummary, Workspace } from "../contract/index.ts";
import type { Bus } from "../core/index.ts";
import type { Store } from "../store/index.ts";
import { envSummary } from "../workspace/env.ts";

export interface EnvSummaries {
  get(workspace: string, repo: string): RepoEnvSummary | undefined;
  refresh(): Promise<void>;
  stop(): void;
}

export function createEnvSummaries(deps: { store: Store; bus: Bus }): EnvSummaries {
  const { store, bus } = deps;
  let cache = new Map<string, RepoEnvSummary>();
  let busy = false;
  let again = false;
  let stopped = false;
  const key = (w: string, r: string) => `${w}|${r}`;

  async function pass(): Promise<void> {
    const next = new Map<string, RepoEnvSummary>();
    const changed = new Set<string>();
    for (const w of store.list<Workspace>("workspaces")) {
      for (const r of w.repos ?? []) {
        if (stopped) return;
        const s = await envSummary(r.path).catch(() => undefined);
        if (!s) continue;
        next.set(key(w.id, r.id), s);
        if (JSON.stringify(cache.get(key(w.id, r.id))) !== JSON.stringify(s)) changed.add(w.id);
      }
    }
    cache = next;
    for (const id of changed) {
      const w = store.get<Workspace>("workspaces", id);
      if (w && !stopped) bus.emit("state", { entity: "workspace", id, value: w });
    }
  }

  async function refresh(): Promise<void> {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      do {
        again = false;
        await pass().catch(() => undefined);
      } while (again && !stopped);
    } finally {
      busy = false;
    }
  }

  const off = bus.on("state", (f) => {
    if (f.entity === "workspace") void refresh();
  });
  return {
    get: (w, r) => cache.get(key(w, r)),
    refresh,
    stop() {
      stopped = true;
      off();
    },
  };
}
