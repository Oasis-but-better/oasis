// Pairing codes and device tokens. Both live in the Store so the `oasis pair` CLI process
// (which writes a code) and the daemon process (which checks it) share them.
// Tokens: 256 random bits, so sha256 with a fixed domain salt is enough; only the hash is stored.

import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Clock } from "../core/interfaces.ts";
import { systemClock } from "../core/clock.ts";
import type { Store, TokenRow } from "../store/index.ts";

export const DEFAULT_CODE_TTL_MS = 5 * 60_000;
const CODE_PREFIX = "pair:";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const codeId = (code: string) => CODE_PREFIX + sha(`oasis-code-v1:${code}`);

export function hashToken(token: string): string {
  return sha(`oasis-token-v1:${token}`);
}

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Make a 6-digit code, valid for ttlMs and one use. Stored hashed in the settings table. */
export function createPairCode(
  store: Store,
  opts: { clock?: Clock; ttlMs?: number } = {},
): { code: string; expiresAt: string } {
  const clock = opts.clock ?? systemClock;
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(clock.now().getTime() + (opts.ttlMs ?? DEFAULT_CODE_TTL_MS)).toISOString();
  store.upsert("settings", codeId(code), { expires_at: expiresAt });
  return { code, expiresAt };
}

/** True once per valid, unexpired code. The row is deleted on any attempt that finds it. */
export function consumePairCode(store: Store, code: string, clock: Clock = systemClock): boolean {
  const id = codeId(code);
  return store.transaction((tx) => {
    const row = tx.get<{ expires_at: string }>("settings", id);
    if (!row) return false;
    tx.remove("settings", id);
    return new Date(row.expires_at).getTime() > clock.now().getTime();
  });
}

export function clearPairCodes(store: Store): void {
  store.db.prepare("DELETE FROM settings WHERE id LIKE 'pair:%'").run();
}

/** Mint a token for a device and store its hash. The token is returned once and never stored. */
export function issueToken(store: Store, device: string): string {
  const token = newToken();
  store.addToken(hashToken(token), device);
  return token;
}

export function listDevices(store: Store): TokenRow[] {
  return store.listTokens();
}

/** Revoke by full hash or a unique prefix (for `oasis pair --revoke`). Returns the revoked hash. */
export function revokeDevice(store: Store, hashOrPrefix: string): string {
  if (hashOrPrefix.length < 4) throw new Error("hash prefix too short");
  const hits = store.listTokens().filter((t) => t.revoked_at === null && t.hash.startsWith(hashOrPrefix));
  if (hits.length === 0) throw new Error("no active token matches");
  if (hits.length > 1) throw new Error("prefix matches more than one token");
  const hash = hits[0]!.hash;
  store.revokeToken(hash);
  return hash;
}
