// pi-ai credentials in the Keychain, through the same `KeySource` as plain API keys.
// Oasis's own agent takes API keys only: a key is stored raw under the provider id. Subscriptions run in their own
// vendor CLI, never here. An OAuth sign-in stored by an earlier version leaves a marker under the provider id and
// chunks under `<provider>.oauth.<i>`: `read` ignores it, `modify` refuses to write one, `delete` still cleans it.
// Nothing here logs a value.

import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { KeySource } from "./keys.ts";

const MARKER = "oasis-oauth:";
const OAUTH_REFUSED = "Oasis's own agent takes API keys only; subscriptions run in their own CLI";
const chunkAccount = (provider: string, i: number) => `${provider}.oauth.${i}`;

/** True for the marker an OAuth credential leaves under the provider id. */
export const isOAuthMarker = (v: string | undefined): boolean => v !== undefined && v.startsWith(MARKER);

/** The raw API key, or undefined when the account holds a leftover OAuth marker or nothing. */
export const apiKeyOnly = (v: string | undefined): string | undefined => (v === undefined || isOAuthMarker(v) ? undefined : v);

async function dropOAuth(keys: KeySource, provider: string, marker: string | undefined): Promise<void> {
  const n = marker && isOAuthMarker(marker) ? Number(marker.slice(MARKER.length)) : 0;
  for (let i = 0; i < n; i++) await keys.remove(chunkAccount(provider, i));
}

/** A pi-ai `CredentialStore` over a `KeySource`. `known` lists provider ids for `list()` (a Keychain has no enumeration). */
export function keychainCredentialStore(keys: KeySource, known: () => readonly string[] = () => []): CredentialStore {
  const locks = new Map<string, Promise<unknown>>();
  const serial = <T>(id: string, fn: () => Promise<T>): Promise<T> => {
    const run = (locks.get(id) ?? Promise.resolve()).then(fn, fn);
    locks.set(id, run.catch(() => undefined));
    return run;
  };
  const read = async (id: string): Promise<Credential | undefined> => {
    const raw = await keys.get(id);
    if (raw === undefined) return undefined;
    if (isOAuthMarker(raw)) return undefined;
    return { type: "api_key", key: raw };
  };
  return {
    read: (id) => read(id),
    async list() {
      const out: CredentialInfo[] = [];
      for (const id of known()) {
        const c = await read(id);
        if (c) out.push({ providerId: id, type: c.type });
      }
      return out;
    },
    modify: (id, fn) =>
      serial(id, async () => {
        const current = await read(id);
        const next = await fn(current);
        if (!next) return current;
        const old = await keys.get(id);
        if (next.type !== "api_key") throw new Error(OAUTH_REFUSED);
        if (next.key === undefined || !(await keys.set(id, next.key))) throw new Error(`could not store the ${id} key in the Keychain`);
        await dropOAuth(keys, id, old);
        return next;
      }),
    delete: (id) =>
      serial(id, async () => {
        await dropOAuth(keys, id, await keys.get(id));
        await keys.remove(id);
      }),
  };
}
