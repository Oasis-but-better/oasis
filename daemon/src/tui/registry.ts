// Provider and model lists for the lead step, built from pi-ai's registry. Pure: the registry is passed in.

import { DEFAULT_MODELS } from "../daemon/provider.ts";

/** The slice of pi-ai `Models` the lists need. */
export interface Registry {
  getProviders(): readonly {
    id: string;
    name: string;
    auth: { apiKey?: { name: string; login?: unknown }; oauth?: { name: string; isSubscription?: boolean } };
  }[];
  getModels(provider?: string): readonly {
    id: string;
    name?: string;
    contextWindow: number;
    maxTokens: number;
    cost: { input: number; output: number; cacheRead: number };
  }[];
}

export interface ProviderRow {
  id: string;
  name: string;
  /** `key`, `env` (ambient credentials only), `sign in (<plan>)`, or both joined by ` · `. */
  auth: string;
  /** The provider takes a typed API key. */
  key: boolean;
  oauth: { name: string } | undefined;
  models: number;
}

export interface ModelRow {
  id: string;
  name: string;
  window: number;
  maxOutput: number;
  /** USD per 1M tokens. */
  price: { input: number; cached: number; output: number };
  isDefault: boolean;
}

export function authLabel(p: ReturnType<Registry["getProviders"]>[number]): string {
  const parts: string[] = [];
  if (p.auth.apiKey) parts.push(p.auth.apiKey.login ? "key" : "env");
  if (p.auth.oauth) parts.push(p.auth.oauth.isSubscription ? `sign in (${p.auth.oauth.name})` : "sign in");
  return parts.join(" · ");
}

export function buildProviderRows(reg: Registry): ProviderRow[] {
  return reg
    .getProviders()
    .map((p) => ({
      id: p.id,
      name: p.name,
      auth: authLabel(p),
      key: Boolean(p.auth.apiKey?.login),
      oauth: p.auth.oauth ? { name: p.auth.oauth.name } : undefined,
      models: reg.getModels(p.id).length,
    }))
    .filter((r) => r.models > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Case-insensitive match on id and name. */
export function filterRows<T extends { id: string; name: string }>(rows: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q === "" ? [...rows] : rows.filter((r) => r.id.toLowerCase().includes(q) || r.name.toLowerCase().includes(q));
}

export function buildModelRows(reg: Registry, provider: string): ModelRow[] {
  const list = reg.getModels(provider);
  const want = DEFAULT_MODELS[provider] ?? list[0]?.id;
  return list.map((m) => ({
    id: m.id,
    name: m.name ?? m.id,
    window: m.contextWindow,
    maxOutput: m.maxTokens,
    price: { input: m.cost.input, cached: m.cost.cacheRead, output: m.cost.output },
    isDefault: m.id === want,
  }));
}

/** 80% of the model's window. */
export const COMPACTION_RATIO = 0.8;
export const defaultCompaction = (window: number): number => Math.floor(window * COMPACTION_RATIO);

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`;
  return String(n);
}

const usd = (n: number) => (n >= 1 ? n.toFixed(2) : n === 0 ? "0" : String(+n.toFixed(3)));

/** `in · cached · out` per 1M tokens. */
export const formatPrice = (p: ModelRow["price"]): string => `$${usd(p.input)} · $${usd(p.cached)} · $${usd(p.output)}`;

/** A whole number of tokens from user text: "800000", "800k", "0.8m". undefined when it is not one. */
export function parseTokens(text: string): number | undefined {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(text);
  if (!m) return undefined;
  const unit = m[2]!.toLowerCase();
  const n = Math.round(Number(m[1]) * (unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1));
  return n >= 1 ? n : undefined;
}
