// Builds, signs and installs `oasis-vault` (daemon/vault/), and records what the helper checks at release time:
// the node binary and the daemon's start arguments, in `~/.oasis/vault.json`. Used by `oasis setup` and `oasis update`.
// Without a codesigning identity nothing is installed and the daemon falls back to a Keychain item (readiness warns).

import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Store } from "../store/index.ts";
import type { CliContext } from "./context.ts";
import { daemonEntry } from "./slots.ts";

export interface Identity {
  sha1: string;
  name: string;
}

/** Lines of `security find-identity -v -p codesigning`: `  1) <40 hex> "Apple Development: Name (TEAM)"`. */
export function parseIdentities(out: string): Identity[] {
  const found: Identity[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.+)"/.exec(line);
    if (m) found.push({ sha1: m[1]!.toUpperCase(), name: m[2]! });
  }
  return found;
}

/** `vault_identity` (a SHA-1 or part of the name) picks one; else Apple Development first; else the first. */
export function pickIdentity(list: Identity[], chosen?: string): Identity | undefined {
  if (chosen) {
    const c = chosen.toLowerCase();
    const hit = list.find((i) => i.sha1.toLowerCase() === c || i.name.toLowerCase().includes(c));
    if (hit) return hit;
  }
  return list.find((i) => i.name.startsWith("Apple Development")) ?? list[0];
}

/** The `vault_identity` setting: the environment first, then the settings row in the database. */
function chosenIdentity(ctx: CliContext): string | undefined {
  if (ctx.env.OASIS_VAULT_IDENTITY) return ctx.env.OASIS_VAULT_IDENTITY;
  if (!existsSync(join(ctx.paths.data, "oasis.db"))) return undefined;
  const store = new Store({ dataDir: ctx.paths.data });
  try {
    const v = (store.get("settings", "global") as { vault_identity?: unknown } | undefined)?.vault_identity;
    return typeof v === "string" && v !== "" ? v : undefined;
  } catch {
    return undefined;
  } finally {
    store.close();
  }
}

export const vaultBinPath = (ctx: CliContext): string => join(ctx.paths.root, "bin", "oasis-vault");
export const vaultConfigPath = (ctx: CliContext): string => join(ctx.paths.root, "vault.json");

/** The command line the daemon runs with: exactly what `oasis-vault` compares its parent against. */
export function daemonArgv(ctx: CliContext): string[] {
  return [ctx.nodePath, daemonEntry(ctx), "start", "--foreground"];
}

export function writeVaultConfig(ctx: CliContext): void {
  let node = ctx.nodePath;
  try {
    node = realpathSync(ctx.nodePath); // the kernel reports the resolved path
  } catch {
    // keep the given path
  }
  mkdirSync(ctx.paths.root, { recursive: true });
  writeFileSync(vaultConfigPath(ctx), JSON.stringify({ node, argv: daemonArgv(ctx) }, null, 2) + "\n", { mode: 0o600 });
}

export interface VaultSetupResult {
  ok: boolean;
  message: string;
}

/** `vaultDir`: the folder that holds `build.sh`. Never throws. */
export async function installVault(ctx: CliContext, vaultDir: string): Promise<VaultSetupResult> {
  const { runner } = ctx;
  try {
    const found = await runner.run("security", ["find-identity", "-v", "-p", "codesigning"], { timeoutMs: 20_000 });
    const id = pickIdentity(parseIdentities(found.stdout), chosenIdentity(ctx));
    if (!id) return { ok: false, message: "no codesigning identity: secrets stay behind the Keychain fallback (open Xcode, sign in, then run: oasis setup)" };
    const out = vaultBinPath(ctx);
    const build = await runner.run("bash", [join(vaultDir, "build.sh"), id.sha1, out], { timeoutMs: 5 * 60_000 });
    if (build.code !== 0) return { ok: false, message: `oasis-vault build failed: ${(build.stderr.trim() || build.stdout.trim()).split("\n").slice(-2).join(" | ")}` };
    const init = await runner.run(out, [], { input: '{"cmd":"init"}\n', timeoutMs: 60_000 });
    if (init.code !== 0 || !/"ok":\s*true/.test(init.stdout)) return { ok: false, message: `oasis-vault init failed: ${init.stdout.trim() || init.stderr.trim()}` };
    writeVaultConfig(ctx);
    return { ok: true, message: `oasis-vault installed, signed by ${id.name}` };
  } catch (e) {
    return { ok: false, message: `oasis-vault setup failed: ${(e as Error).message}` };
  }
}

/** `daemon/vault/` next to this install's `dist/`. */
export const vaultDirOf = (entry: string): string => join(dirname(entry), "..", "..", "vault");
