// pi-ai credentials in the Keychain, through the same `KeySource` as plain API keys.
// An API key is stored raw under the provider id. An OAuth credential is JSON, split in chunks because
// `security -i` takes one line of about 4 KB: the provider account holds a marker, the chunks sit under
// `<provider>.oauth.<i>`. Nothing here logs a value.

import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { KeySource } from "./keys.ts";

const MARKER = "oasis-oauth:";
const CHUNK = 2000;
const chunkAccount = (provider: string, i: number) => `${provider}.oauth.${i}`;

/** True for the marker an OAuth credential leaves under the provider id. */
export const isOAuthMarker = (v: string | undefined): boolean => v !== undefined && v.startsWith(MARKER);

/** The raw API key, or undefined when the account holds an OAuth credential or nothing. */
export const apiKeyOnly = (v: string | undefined): string | undefined => (v === undefined || isOAuthMarker(v) ? undefined : v);

async function readOAuth(keys: KeySource, provider: string, marker: string): Promise<Credential | undefined> {
  const n = Number(marker.slice(MARKER.length));
  if (!Number.isInteger(n) || n < 1) return undefined;
  let json = "";
  for (let i = 0; i < n; i++) {
    const part = await keys.get(chunkAccount(provider, i));
    if (part === undefined) return undefined;
    json += part;
  }
  try {
    const c = JSON.parse(json) as Credential;
    return c.type === "oauth" ? c : undefined;
  } catch {
    return undefined;
  }
}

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
    if (isOAuthMarker(raw)) return readOAuth(keys, id, raw);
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
        if (next.type === "api_key") {
          if (next.key === undefined || !(await keys.set(id, next.key))) throw new Error(`could not store the ${id} key in the Keychain`);
          await dropOAuth(keys, id, old);
          return next;
        }
        const json = JSON.stringify(next);
        const parts = Math.ceil(json.length / CHUNK);
        for (let i = 0; i < parts; i++) {
          if (!(await keys.set(chunkAccount(id, i), json.slice(i * CHUNK, (i + 1) * CHUNK)))) throw new Error(`could not store the ${id} sign-in in the Keychain`);
        }
        if (!(await keys.set(id, `${MARKER}${parts}`))) throw new Error(`could not store the ${id} sign-in in the Keychain`);
        // Chunks of a longer earlier credential are now unused.
        for (let i = parts; old && isOAuthMarker(old) && i < Number(old.slice(MARKER.length)); i++) await keys.remove(chunkAccount(id, i));
        return next;
      }),
    delete: (id) =>
      serial(id, async () => {
        await dropOAuth(keys, id, await keys.get(id));
        await keys.remove(id);
      }),
  };
}
