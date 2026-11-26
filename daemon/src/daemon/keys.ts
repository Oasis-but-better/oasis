// Provider API keys for the daemon. The real source is the vault, scope `oasis` (`vaultKeySource`); the Keychain
// source is the legacy one that `migrateLegacyKeys` empties into it; tests use the in-memory one.
// A key is never logged, returned in an ack or written to the store.

import { deleteKey, getKey, hasKey, setKey } from "../cli/keychain.ts";
import type { Runner } from "../cli/runner.ts";
import type { Vault } from "./vault.ts";

export interface KeySource {
  get(provider: string): Promise<string | undefined>;
  /** False when the key could not be stored. */
  set(provider: string, key: string): Promise<boolean>;
  remove(provider: string): Promise<boolean>;
  has(provider: string): Promise<boolean>;
}

export function keychainKeySource(runner: Runner): KeySource {
  return {
    get: (p) => getKey(runner, p),
    set: (p, k) => setKey(runner, p, k),
    remove: (p) => deleteKey(runner, p),
    has: (p) => hasKey(runner, p),
  };
}

/** Oasis's own keys (Groq, the lead's API key, APNs) in the vault scope `oasis`. */
export const OASIS_SCOPE = "oasis";

export function vaultKeySource(vault: Vault): KeySource {
  return {
    get: async (p) => vault.get(OASIS_SCOPE, p),
    set: async (p, k) => (vault.set(OASIS_SCOPE, p, k), true),
    remove: async (p) => (vault.remove(OASIS_SCOPE, p), true),
    has: async (p) => vault.get(OASIS_SCOPE, p) !== undefined,
  };
}

/**
 * Copy each legacy Keychain item into the vault, check the copy, then delete the item. Run at every start: a key
 * stored by `oasis setup` (which cannot reach the vault) moves in at the next start. A failed copy leaves the item.
 * Returns the accounts moved. Nothing is logged or returned about a value.
 */
export async function migrateLegacyKeys(legacy: KeySource, vault: Vault, accounts: Iterable<string>): Promise<string[]> {
  const moved: string[] = [];
  for (const a of new Set(accounts)) {
    const v = await legacy.get(a).catch(() => undefined);
    if (v === undefined) continue;
    if (vault.protection === "memory") continue; // memory only: keep the Keychain copy
    // A Keychain item is newer than the vault's (only `oasis setup` still writes there), so it wins.
    vault.set(OASIS_SCOPE, a, v);
    // Verify against the file on disk (re-opened and decrypted), not the in-memory copy, before the old item goes.
    const back = vault.readBack ? vault.readBack(OASIS_SCOPE, a) : vault.get(OASIS_SCOPE, a);
    if (back !== v) continue;
    await legacy.remove(a);
    moved.push(a);
  }
  return moved;
}

export function memoryKeySource(initial: Record<string, string> = {}): KeySource {
  const keys = new Map(Object.entries(initial));
  return {
    get: async (p) => keys.get(p),
    set: async (p, k) => (keys.set(p, k), true),
    remove: async (p) => keys.delete(p),
    has: async (p) => keys.has(p),
  };
}
