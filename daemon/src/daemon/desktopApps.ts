// The vendors' desktop apps on this Mac, and the CLI each app ships. Read from the bundles on disk, never assumed;
// no app is launched here. The app is the preferred way to work; the CLI is what Oasis probes and reads usage from.
// A CLI on PATH always wins: the bundled one is used only when PATH has none.

import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DesktopAppInfo, DesktopAppProvider, WorkerProvider } from "../contract/index.ts";
import type { Runner, RunResult } from "../cli/runner.ts";

/** The file system, injected so tests need no real apps. */
export interface AppFs {
  exists(path: string): boolean;
  /** Names in a folder; empty when it is missing. */
  list(path: string): string[];
}

export const realAppFs: AppFs = {
  exists: (p) => existsSync(p),
  list: (p) => {
    try {
      return readdirSync(p);
    } catch {
      return [];
    }
  },
};

interface DesktopApp {
  /** Bundle folder names to look for, in order, in /Applications then ~/Applications. */
  bundles: readonly string[];
  /** Path of the CLI inside a bundle, relative to the bundle folder. */
  bundledCli?: string;
}

/** "Antigravity IDE.app" is a separate product: only the exact bundle names below count. */
const APPS: Record<DesktopAppProvider, DesktopApp> = {
  "claude-code": { bundles: ["Claude.app"] },
  codex: { bundles: ["ChatGPT.app", "Codex.app"], bundledCli: "Contents/Resources/codex" },
  antigravity: { bundles: ["Antigravity.app"] },
};

export const isDesktopProvider = (p: WorkerProvider): p is DesktopAppProvider => p in APPS;

const appDirs = (home: string): string[] => ["/Applications", join(home, "Applications")];

export interface FoundApp {
  /** The bundle's name without `.app`, such as "ChatGPT". */
  name: string;
  /** Absolute path of the `.app` folder. */
  path: string;
}

export function findDesktopApp(provider: WorkerProvider, fs: AppFs = realAppFs, home: string = homedir()): FoundApp | undefined {
  if (!isDesktopProvider(provider)) return undefined;
  for (const dir of appDirs(home)) {
    for (const b of APPS[provider].bundles) {
      const path = join(dir, b);
      if (fs.exists(path)) return { name: b.replace(/\.app$/, ""), path };
    }
  }
  return undefined;
}

/** The app and its version (CFBundleShortVersionString); the version is left out when the plist is unreadable. */
export async function readDesktopApp(run: Runner, provider: WorkerProvider, fs?: AppFs, home?: string): Promise<DesktopAppInfo | undefined> {
  const app = findDesktopApp(provider, fs, home);
  if (!app) return undefined;
  const r = await run.run("/usr/bin/plutil", ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(app.path, "Contents", "Info.plist")], { timeoutMs: 10_000 });
  const version = r.code === 0 ? r.stdout.trim() : "";
  return { name: app.name, ...(version ? { version } : {}) };
}

/** "2.1.330" > "2.1.9": compare dot-separated numbers, not text. */
function byVersionDesc(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const CLAUDE_BIN = join("claude.app", "Contents", "MacOS", "claude");

/**
 * The CLI the vendor's app ships, when it is on disk. Claude keeps one per version under
 * `~/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app/Contents/MacOS/claude`: the newest wins.
 * Codex ships one inside the ChatGPT app. Antigravity ships none.
 */
export function bundledCliPath(provider: WorkerProvider, fs: AppFs = realAppFs, home: string = homedir()): string | undefined {
  if (provider === "claude-code") {
    const root = join(home, "Library", "Application Support", "Claude", "claude-code");
    for (const version of fs.list(root).filter((v) => /^\d+(\.\d+)*$/.test(v)).sort(byVersionDesc)) {
      for (const dir of [join(root, version), ...fs.list(join(root, version)).map((sub) => join(root, version, sub))]) {
        const bin = join(dir, CLAUDE_BIN);
        if (fs.exists(bin)) return bin;
      }
    }
    return undefined;
  }
  if (!isDesktopProvider(provider)) return undefined;
  const rel = APPS[provider].bundledCli;
  if (!rel) return undefined;
  for (const dir of appDirs(home)) {
    for (const b of APPS[provider].bundles) {
      const bin = join(dir, b, rel);
      if (fs.exists(bin)) return bin;
    }
  }
  return undefined;
}

/**
 * The program to run for a CLI, and its `--version` result. PATH first: `bin` as the Mac has it. Only when PATH has
 * no such program, the CLI bundled in the vendor's app, if there is one.
 */
export async function resolveCli(run: Runner, provider: WorkerProvider, bin: string, fs?: AppFs, home?: string): Promise<{ bin: string; version: RunResult }> {
  const onPath = await run.run(bin, ["--version"], { timeoutMs: 15_000 });
  if (!onPath.notFound) return { bin, version: onPath };
  const bundled = bundledCliPath(provider, fs, home);
  if (!bundled) return { bin, version: onPath };
  return { bin: bundled, version: await run.run(bundled, ["--version"], { timeoutMs: 15_000 }) };
}

/** The `/usr/bin/open` argv that opens the vendor's app for a folder. No shell is involved: every value is one argument. */
export function openAppArgv(provider: DesktopAppProvider, appPath: string, folder: string): { argv: string[]; with_folder: boolean } {
  const q = encodeURIComponent(folder);
  switch (provider) {
    // The app's own Finder action opens `claude://code/new?folder=<encoded>`, and its URL handler reads `folder`.
    case "claude-code": return { argv: ["-a", appPath, `claude://code/new?folder=${q}`], with_folder: true };
    // The app's URL handler for `codex://threads/new` reads `path` (an absolute folder).
    case "codex": return { argv: ["-a", appPath, `codex://threads/new?path=${q}`], with_folder: true };
    // The app registers `antigravity://` and no folder or file types: it opens, with no folder.
    case "antigravity": return { argv: [appPath], with_folder: false };
  }
}
