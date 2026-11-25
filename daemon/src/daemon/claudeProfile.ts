// The lead's own Claude account: plan name and email, from Anthropic's OAuth profile endpoint. The Claude Code CLI on
// this Mac may be signed in to another account, so the CLI's status is not used for the lead's plan. Cached for an
// hour per access token; a failure leaves the plan out. The token is never logged.

import type { CredentialStore } from "@earendil-works/pi-ai";

export interface ClaudeProfile {
  plan?: string;
  account?: string;
}

export const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const TTL_MS = 60 * 60 * 1000;
const FAIL_TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 5_000;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Defensive: the profile shape is not documented. Reads `organization.organization_type` / `rate_limit_tier` and `account.email`. */
export function parseClaudeProfile(json: unknown): ClaudeProfile {
  const doc = obj(json);
  const org = obj(doc.organization);
  const acct = obj(doc.account);
  const kind = str(org.organization_type).toLowerCase();
  const tier = str(org.rate_limit_tier).toLowerCase();
  const mult = /(\d+)x/.exec(tier)?.[1];
  let plan: string | undefined;
  if (kind.includes("max") || (!kind && (tier.includes("max") || acct.has_claude_max === true))) plan = mult ? `Max ${mult}x` : "Max";
  else if (kind.includes("pro") || (!kind && acct.has_claude_pro === true)) plan = "Pro";
  else if (kind.includes("enterprise")) plan = "Enterprise";
  else if (kind.includes("team")) plan = "Team";
  else if (kind.includes("free")) plan = "Free";
  const email = str(acct.email);
  return { ...(plan ? { plan } : {}), ...(email ? { account: email } : {}) };
}

export function createClaudeProfile(
  credentials: CredentialStore, fetchFn: typeof globalThis.fetch = globalThis.fetch, now: () => number = Date.now,
): () => Promise<ClaudeProfile> {
  let cached: { token: string; at: number; ttl: number; value: ClaudeProfile } | undefined;
  return async () => {
    try {
      const c = await credentials.read("anthropic");
      if (!c || c.type !== "oauth" || !c.access) return {};
      if (cached && cached.token === c.access && now() - cached.at < cached.ttl) return cached.value;
      let value: ClaudeProfile = {};
      let ttl = FAIL_TTL_MS;
      try {
        const res = await fetchFn(PROFILE_URL, {
          headers: { authorization: `Bearer ${c.access}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.ok) {
          value = parseClaudeProfile(await res.json());
          if (value.plan || value.account) ttl = TTL_MS;
        }
      } catch {
        // offline or refused: no plan
      }
      cached = { token: c.access, at: now(), ttl, value };
      return value;
    } catch {
      return {};
    }
  };
}
