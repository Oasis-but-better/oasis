// Temporary vault interface. The encrypted, Keychain-backed implementation replaces `createMemoryVault`.
// Docs: daemon/environment.md, "Vault and oasis-vault".

export interface Vault {
  /** scope = workspace id, or "oasis" for Oasis's own keys. */
  get(scope: string, name: string): string | undefined;
  set(scope: string, name: string, value: string, meta?: { tier?: "test" | "dev" | "production"; by?: "app" | "mac" }): void;
  remove(scope: string, name: string): void;
  list(scope: string): { name: string; set_at: string; tier?: string }[];
  /** Every stored value, for redaction. */
  values(): string[];
  readonly protection: string;
}

export function createMemoryVault(): Vault {
  const data = new Map<string, Map<string, { value: string; set_at: string; tier?: string }>>();
  return {
    protection: "memory",
    get: (scope, name) => data.get(scope)?.get(name)?.value,
    set(scope, name, value, meta) {
      const m = data.get(scope) ?? new Map();
      m.set(name, { value, set_at: new Date().toISOString(), ...(meta?.tier ? { tier: meta.tier } : {}) });
      data.set(scope, m);
    },
    remove: (scope, name) => void data.get(scope)?.delete(name),
    list: (scope) => [...(data.get(scope) ?? [])].map(([name, v]) => ({ name, set_at: v.set_at, ...(v.tier ? { tier: v.tier } : {}) })),
    values: () => [...data.values()].flatMap((m) => [...m.values()].map((v) => v.value)),
  };
}
