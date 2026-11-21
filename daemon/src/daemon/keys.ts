// Provider API keys for the daemon. The real source is the macOS Keychain (through the CLI's keychain module);
// tests use the in-memory one. A key is never logged, returned in an ack or written to the store.

import { deleteKey, getKey, hasKey, setKey } from "../cli/keychain.ts";
import type { Runner } from "../cli/runner.ts";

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

export function memoryKeySource(initial: Record<string, string> = {}): KeySource {
  const keys = new Map(Object.entries(initial));
  return {
    get: async (p) => keys.get(p),
    set: async (p, k) => (keys.set(p, k), true),
    remove: async (p) => keys.delete(p),
    has: async (p) => keys.has(p),
  };
}
