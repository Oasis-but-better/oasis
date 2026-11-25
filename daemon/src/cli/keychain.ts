// Provider keys in the macOS Keychain, through the `security` CLI.
// A key is written through `security -i` on stdin, so it never appears in a process argument list.
// Nothing here prints or returns a key.
// Provider keys now live in the vault (`daemon/src/daemon/vault.ts`); these items are the legacy source the daemon
// moves into the vault on start, and the vault's own fallback item (service `dev.oasis.vault`) when `oasis-vault` is missing.

import type { Runner } from "./runner.ts";

export const KEYCHAIN_SERVICE = "oasis";

export interface ProviderKey {
  /** Keychain account name. */
  account: string;
  label: string;
}

export const PROVIDER_KEYS: readonly ProviderKey[] = [
  { account: "deepseek", label: "DeepSeek API key (the lead agent)" },
  { account: "groq", label: "Groq API keys (dictation; several, space separated)" },
];

/** Every function takes an optional service: the vault's fallback item uses `dev.oasis.vault`. */
export async function hasKey(runner: Runner, account: string, service = KEYCHAIN_SERVICE): Promise<boolean> {
  // No -w and no -g: security prints attributes only, never the secret.
  const r = await runner.run("security", ["find-generic-password", "-s", service, "-a", account]);
  return r.code === 0;
}

const quote = (s: string) => `"${s.replace(/[\\"]/g, "\\$&")}"`;

export async function setKey(runner: Runner, account: string, value: string, service = KEYCHAIN_SERVICE): Promise<boolean> {
  if (/[\r\n]/.test(value)) return false;
  const line = `add-generic-password -U -s ${quote(service)} -a ${quote(account)} -w ${quote(value)}\n`;
  const r = await runner.run("security", ["-i"], { input: line });
  // `security -i` can exit 0 after a failed command; confirm the item exists.
  if (r.code !== 0 || r.stderr.trim() !== "") return false;
  return hasKey(runner, account, service);
}

export async function deleteKey(runner: Runner, account: string, service = KEYCHAIN_SERVICE): Promise<boolean> {
  const r = await runner.run("security", ["delete-generic-password", "-s", service, "-a", account]);
  return r.code === 0;
}

/** The key's value, or undefined when none is stored. For the daemon only: callers must never print it. */
export async function getKey(runner: Runner, account: string, service = KEYCHAIN_SERVICE): Promise<string | undefined> {
  const r = await runner.run("security", ["find-generic-password", "-s", service, "-a", account, "-w"]);
  const v = r.stdout.replace(/\r?\n$/, "");
  return r.code === 0 && v !== "" ? v : undefined;
}
