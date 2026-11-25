// The lead's provider and model choices for the app: pi-ai's catalog with real context windows, and whether a key or
// sign-in for each provider is stored on this Mac, plus the worker CLIs that can run the lead themselves. Sent in the
// snapshot and again when a key or a CLI's sign-in changes.

import type { LeadCatalogProvider, WorkerCliStatus, WorkerProvider } from "../contract/index.ts";
import { DEFAULT_VENDOR_MODEL, VENDOR_LABELS, VENDOR_WINDOW } from "../agent/vendorLead.ts";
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

/** Order the vendor leads are listed and picked in. Claude Code first: the default for a new install. */
export const VENDOR_LEAD_ORDER: readonly WorkerProvider[] = ["claude-code", "codex", "antigravity", "kimi", "gemini"];

/**
 * The worker CLIs that can run the lead on this Mac (daemon/agent-loop.md, "Vendor lead"): installed, with a lead
 * runtime here. `ready` = signed in. Model `default` is the CLI's own default; the rest are the models the CLI lists.
 */
export function vendorLeadCatalog(clis: readonly WorkerCliStatus[], hasRuntime: (p: WorkerProvider) => boolean): LeadCatalogProvider[] {
  const out: LeadCatalogProvider[] = [];
  for (const p of VENDOR_LEAD_ORDER) {
    const c = clis.find((x) => x.provider === p);
    if (!c?.installed || !hasRuntime(p)) continue;
    const models = [
      { id: DEFAULT_VENDOR_MODEL, name: "CLI default", window: VENDOR_WINDOW },
      ...(c.models ?? []).filter((m) => m.id !== DEFAULT_VENDOR_MODEL).map((m) => ({ id: m.id, name: m.name, window: VENDOR_WINDOW })),
    ];
    out.push({ id: p, name: VENDOR_LABELS[p], billing: "subscription", ready: c.signed_in, models, runtime: "vendor" });
  }
  return out;
}

/** Vendors first, then pi-ai's providers; ready ones first, each group keeping its order. */
export function mergeLeadCatalogs(vendors: readonly LeadCatalogProvider[], pi: readonly LeadCatalogProvider[]): LeadCatalogProvider[] {
  const all = [...vendors, ...pi];
  return [...all.filter((p) => p.ready), ...all.filter((p) => !p.ready)];
}

/**
 * The lead provider for a Mac with none chosen yet: Claude Code when signed in, else the first ready vendor, else the
 * first ready API or sign-in provider (Oasis's own loop). Undefined while nothing is ready.
 */
export function defaultLeadProvider(catalog: readonly LeadCatalogProvider[]): string | undefined {
  return (catalog.find((p) => p.runtime === "vendor" && p.ready) ?? catalog.find((p) => p.ready))?.id;
}
