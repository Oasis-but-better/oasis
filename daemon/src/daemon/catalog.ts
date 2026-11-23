// The lead's provider and model choices for the app: pi-ai's catalog with real context windows, and whether a key or
// sign-in for each provider is stored on this Mac. Sent in the snapshot and again when a key changes.

import type { LeadCatalogProvider } from "../contract/index.ts";
import type { Registry } from "../tui/registry.ts";
import { isOAuthMarker } from "./credentials.ts";
import type { KeySource } from "./keys.ts";

/** Providers the app always lists, in this order. Others appear once a key or sign-in for them is stored. */
export const FEATURED_PROVIDERS = ["anthropic", "deepseek", "openai", "google", "openai-codex"];

/** A dated snapshot id ("claude-haiku-4-5-20251001") repeats its alias; the app lists the alias only. */
const DATED = /-\d{8}$/;

export async function buildLeadCatalog(reg: Registry, keys: KeySource, extra: readonly string[] = []): Promise<LeadCatalogProvider[]> {
  const known = new Map(reg.getProviders().map((p) => [p.id, p]));
  const ids = [...new Set([...FEATURED_PROVIDERS, ...extra])].filter((id) => known.has(id));
  const out: LeadCatalogProvider[] = [];
  for (const id of ids) {
    const p = known.get(id)!;
    const models = reg.getModels(id).filter((m) => !DATED.test(m.id)).map((m) => ({ id: m.id, name: m.name ?? m.id, window: m.contextWindow }));
    if (models.length === 0) continue;
    const stored = await keys.get(id).catch(() => undefined);
    // A stored sign-in bills to the plan; with nothing stored, a provider that takes no key is sign-in only.
    const billing = isOAuthMarker(stored) || (!stored && !p.auth.apiKey) ? "subscription" : "api";
    out.push({ id, name: p.name, billing, ready: stored !== undefined, models });
  }
  // Providers this Mac can use come first; the rest keep their order.
  return [...out.filter((p) => p.ready), ...out.filter((p) => !p.ready)];
}
