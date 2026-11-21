// Test only: a store with one workspace over real temp repo folders, and a ToolContext.

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Workspace } from "../contract/index.ts";
import type { ToolContext } from "../core/index.ts";
import { fixedClock } from "../core/index.ts";
import { Store } from "../store/index.ts";

export function tmpDir(prefix = "oasis-d-"): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
}

export interface Kit {
  dir: string;
  store: Store;
  ws: Workspace;
  /** Repo folders by short name. */
  repos: Record<string, string>;
  ctx(call?: string): ToolContext;
  close(): void;
}

export function kit(repoNames: string[] = ["app"]): Kit {
  const dir = tmpDir();
  const store = new Store({ dataDir: join(dir, "data"), clock: fixedClock() });
  const repos: Record<string, string> = {};
  const ws: Workspace = {
    id: "ws1", name: "WS One", folder: join(dir, "ws"), memory: [], agent_provider: "deepseek-flash", worker_provider: "claude-code",
    archived: false,
    repos: repoNames.map((n) => {
      const p = join(dir, "ws", n);
      mkdirSync(p, { recursive: true });
      repos[n] = p;
      return { id: `me/${n}`, workspace: "ws1", path: p, check: null, default_branch: "main" };
    }),
  };
  store.upsert("workspaces", ws.id, ws, ws.id);
  return {
    dir, store, ws, repos,
    ctx: (call = "call-1") => ({ workspace: "ws1", session: "agent:ws1", call, store, clock: fixedClock() }),
    close: () => {
      try {
        store.close();
      } catch {
        // Already closed.
      }
    },
  };
}
