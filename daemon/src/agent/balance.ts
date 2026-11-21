// DeepSeek balance: GET https://api.deepseek.com/user/balance (shape from DeepSeek's docs; the live call
// is checked later with a key the user stores). fetch and the key are injected: nothing here reads the
// environment, a shell profile or the Keychain.

import type { Clock } from "../core/index.ts";
import type { Store } from "../store/index.ts";

export interface BalanceInfo {
  currency: string;
  total: number;
  granted: number;
  topped_up: number;
}

export interface BalanceReading {
  provider: string;
  available: boolean;
  balances: BalanceInfo[];
  /** Preferred currency's total (USD if present, else the first). */
  amount: number;
  currency: string;
  read_at: string;
}

export const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
export const BALANCE_POLL_MS = 15 * 60 * 1000;

export function parseDeepseekBalance(json: unknown, readAt: string): BalanceReading {
  const o = json as { is_available?: unknown; balance_infos?: unknown };
  if (typeof o?.is_available !== "boolean" || !Array.isArray(o.balance_infos)) throw new Error("unexpected balance response");
  const balances = (o.balance_infos as Record<string, unknown>[]).map((b) => ({
    currency: String(b.currency),
    total: Number(b.total_balance),
    granted: Number(b.granted_balance),
    topped_up: Number(b.topped_up_balance),
  }));
  const pick = balances.find((b) => b.currency === "USD") ?? balances[0];
  return {
    provider: "deepseek",
    available: o.is_available,
    balances,
    amount: pick?.total ?? 0,
    currency: pick?.currency ?? "USD",
    read_at: readAt,
  };
}

export interface BalanceDeps {
  fetch: typeof globalThis.fetch;
  /** Returns the API key, or undefined when none is stored. Called per read; never logged. */
  getKey: () => string | undefined;
  store: Store;
  clock: Clock;
  url?: string;
}

export async function readDeepseekBalance(d: BalanceDeps): Promise<BalanceReading | undefined> {
  const key = d.getKey();
  if (!key) return undefined;
  const res = await d.fetch(d.url ?? DEEPSEEK_BALANCE_URL, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`balance request failed: ${res.status}`);
  return parseDeepseekBalance(await res.json(), d.clock.now().toISOString());
}

/** Reads the balance every 15 minutes and after each turn, and stores it with its read time. */
export class BalancePoller {
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly d: BalanceDeps) {}

  /** Never throws: a failed read keeps the last stored value. */
  async poll(): Promise<BalanceReading | undefined> {
    try {
      const r = await readDeepseekBalance(this.d);
      if (r) this.d.store.upsert("settings", "balance:deepseek", r);
      return r;
    } catch {
      return undefined;
    }
  }

  start(intervalMs = BALANCE_POLL_MS): () => void {
    this.timer = setInterval(() => void this.poll(), intervalMs);
    this.timer.unref();
    return () => this.stop();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
