// Saving the lead choice, and the one live check at setup. Keys go through `apikey.set` (the daemon writes the
// Keychain and records status only); nothing here echoes a key.

import { DEEPSEEK_BALANCE_URL, parseDeepseekBalance } from "../agent/balance.ts";
import type { Ack, Commander } from "./client.ts";

export interface LeadChoice {
  provider: string;
  model: string;
  contextLimit: number;
}

async function must(p: Promise<Ack>, what: string): Promise<void> {
  const a = await p;
  if (!a.ok) throw new Error(`${what}: ${a.error ?? "failed"}`);
}

/** Save `agent_provider`, `agent_model` and `context_limit` into the daemon's settings. */
export async function saveLead(c: Commander, choice: LeadChoice): Promise<void> {
  await must(
    c.command("settings.update", { agent_provider: choice.provider, agent_model: choice.model, context_limit: choice.contextLimit }),
    "could not save the lead",
  );
}

/** Store an API key through the daemon (Keychain). The key leaves this process once, over the local socket. */
export async function saveKey(c: Commander, provider: string, key: string): Promise<void> {
  await must(c.command("apikey.set", { provider, key }), "could not store the key");
}

export interface CheckOutcome {
  ok: boolean;
  detail: string;
}

/** DeepSeek: the balance call. Others: no model call is made, so the key is only reported as stored. */
export async function liveCheck(
  provider: string,
  key: string | undefined,
  fetchFn: typeof globalThis.fetch,
  now: () => string,
): Promise<CheckOutcome> {
  if (provider !== "deepseek") return { ok: true, detail: "stored (no live check for this provider)" };
  if (!key) return { ok: false, detail: "no key to check" };
  try {
    const res = await fetchFn(DEEPSEEK_BALANCE_URL, { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
    if (!res.ok) return { ok: false, detail: res.status === 401 ? "DeepSeek rejected the key (401)" : `DeepSeek answered ${res.status}` };
    const r = parseDeepseekBalance(await res.json(), now());
    return {
      ok: r.available,
      detail: r.available ? `key works, balance ${r.amount} ${r.currency}` : `key works, but the account has no balance (${r.amount} ${r.currency})`,
    };
  } catch (e) {
    return { ok: false, detail: `could not reach DeepSeek: ${(e as Error).message}` };
  }
}
