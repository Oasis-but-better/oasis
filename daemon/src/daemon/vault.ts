// The vault: secrets at rest in `<dataDir>/vault.enc`, AES-256-GCM, written atomically with mode 0600.
// The master key comes from `oasis-vault release` (daemon/environment.md, "Vault and oasis-vault"). Without a usable
// helper the key sits in a Keychain item the `security` CLI can read (`dev.oasis.vault`/`master-fallback`): today's
// protection, reported as "keychain-fallback". If neither key opens an existing file, the vault is memory only and
// never overwrites the file. Reads and writes are synchronous over an in-memory copy. Nothing here logs a value.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { deleteKey, getKey, setKey } from "../cli/keychain.ts";
import type { Runner } from "../cli/runner.ts";

export interface Vault {
  /** Value or undefined. scope = workspace id, or "oasis" for Oasis's own keys. */
  get(scope: string, name: string): string | undefined;
  set(scope: string, name: string, value: string, meta?: { tier?: "test" | "dev" | "production"; by?: "app" | "mac" }): void;
  remove(scope: string, name: string): void;
  /** Names and metadata only. */
  list(scope: string): { name: string; set_at: string; tier?: string }[];
  /** Every stored value. */
  values(): string[];
  /** Scopes that hold at least one value. */
  scopes(): string[];
  /** "helper" | "keychain-fallback" | "memory" */
  readonly protection: string;
  /** Re-open the file on disk and decrypt it: the stored value as it reads from the file, not from memory. Undefined for a memory vault. */
  readBack?(scope: string, name: string): string | undefined;
}

interface Entry {
  value: string;
  set_at: string;
  tier?: string;
  by?: string;
}
type Data = Record<string, Record<string, Entry>>;

export const VAULT_FILE = "vault.enc";
export const FALLBACK_SERVICE = "dev.oasis.vault";
export const FALLBACK_ACCOUNT = "master-fallback";
const MAGIC = Buffer.from("OVLT\x01");

function makeVault(data: Data, protection: string, persist: (d: Data) => void, readFile?: () => Data | undefined): Vault {
  return {
    protection,
    ...(readFile ? { readBack: (scope: string, name: string) => readFile()?.[scope]?.[name]?.value } : {}),
    get: (scope, name) => data[scope]?.[name]?.value,
    set(scope, name, value, meta) {
      (data[scope] ??= {})[name] = { value, set_at: new Date().toISOString(), ...(meta?.tier ? { tier: meta.tier } : {}), ...(meta?.by ? { by: meta.by } : {}) };
      persist(data);
    },
    remove(scope, name) {
      if (!data[scope] || !(name in data[scope])) return;
      delete data[scope][name];
      if (Object.keys(data[scope]).length === 0) delete data[scope];
      persist(data);
    },
    list: (scope) => Object.entries(data[scope] ?? {}).map(([name, e]) => ({ name, set_at: e.set_at, ...(e.tier ? { tier: e.tier } : {}) })),
    values: () => Object.values(data).flatMap((s) => Object.values(s).map((e) => e.value)),
    scopes: () => Object.keys(data),
  };
}

export function createMemoryVault(): Vault {
  return makeVault({}, "memory", () => undefined);
}

export function encryptVault(data: Data, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(MAGIC);
  const ct = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}

/** The data, or undefined for a wrong key or a damaged file. */
export function decryptVault(file: Buffer, key: Buffer): Data | undefined {
  try {
    if (file.length < MAGIC.length + 28 || !file.subarray(0, MAGIC.length).equals(MAGIC)) return undefined;
    const iv = file.subarray(MAGIC.length, MAGIC.length + 12);
    const tag = file.subarray(MAGIC.length + 12, MAGIC.length + 28);
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(MAGIC);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(file.subarray(MAGIC.length + 28)), d.final()]).toString("utf8")) as Data;
  } catch {
    return undefined;
  }
}

/** tmp + fsync + rename + fsync of the folder, so a crash or power loss leaves the old file or the new one, never half of one. */
export function writeAtomic(path: string, bytes: Buffer): void {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  const dir = openSync(dirname(path), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** The master key from `oasis-vault release`, or undefined (helper missing, unsigned, or it refused the caller). */
async function helperKey(runner: Runner, helperPath: string | undefined): Promise<Buffer | undefined> {
  if (!helperPath || !existsSync(helperPath)) return undefined;
  const r = await runner.run(helperPath, [], { input: '{"cmd":"release"}\n', timeoutMs: 20_000 });
  if (r.code !== 0) return undefined;
  try {
    const o = JSON.parse(r.stdout.split("\n")[0] ?? "") as { ok?: boolean; key?: string };
    const key = o.ok && typeof o.key === "string" ? Buffer.from(o.key, "base64") : undefined;
    return key?.length === 32 ? key : undefined;
  } catch {
    return undefined;
  }
}

async function fallbackKey(runner: Runner, create: boolean): Promise<Buffer | undefined> {
  const stored = await getKey(runner, FALLBACK_ACCOUNT, FALLBACK_SERVICE);
  const have = stored ? Buffer.from(stored, "base64") : undefined;
  if (have?.length === 32) return have;
  if (!create) return undefined;
  const fresh = randomBytes(32);
  return (await setKey(runner, FALLBACK_ACCOUNT, fresh.toString("base64"), FALLBACK_SERVICE)) ? fresh : undefined;
}

export async function openVault(opts: { dataDir: string; runner: Runner; helperPath?: string }): Promise<Vault> {
  mkdirSync(opts.dataDir, { recursive: true });
  const path = join(opts.dataDir, VAULT_FILE);
  const file = existsSync(path) ? readFileSync(path) : undefined;
  const persistWith = (key: Buffer) => (d: Data) => writeAtomic(path, encryptVault(d, key));
  const readWith = (key: Buffer) => (): Data | undefined => (existsSync(path) ? decryptVault(readFileSync(path), key) : undefined);

  const helper = await helperKey(opts.runner, opts.helperPath);
  if (helper) {
    let data = file ? decryptVault(file, helper) : {};
    if (!data) {
      // A file written under the fallback key, before the helper existed: re-key it and drop the fallback item.
      const fb = await fallbackKey(opts.runner, false);
      data = fb && file ? decryptVault(file, fb) : undefined;
      if (data) {
        writeAtomic(path, encryptVault(data, helper));
        await deleteKey(opts.runner, FALLBACK_ACCOUNT, FALLBACK_SERVICE);
      }
    }
    if (data) return makeVault(data, "helper", persistWith(helper), readWith(helper));
    return createMemoryVault();
  }

  const fb = await fallbackKey(opts.runner, true);
  if (!fb) return createMemoryVault();
  const data = file ? decryptVault(file, fb) : {};
  return data ? makeVault(data, "keychain-fallback", persistWith(fb), readWith(fb)) : createMemoryVault();
}
