// Paste guard: text that looks like a secret never reaches the lead or the log.

import type { EnvEntry } from "./redact.ts";

const PATTERNS: { re: RegExp; hint: string }[] = [
  { re: /\bsk_live_[A-Za-z0-9]{8,}/, hint: "STRIPE_SECRET_KEY" },
  { re: /\bsk_test_[A-Za-z0-9]{8,}/, hint: "STRIPE_SECRET_KEY" },
  { re: /\bsk-[A-Za-z0-9_-]{16,}/, hint: "API_KEY" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{16,}/, hint: "GITHUB_TOKEN" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{16,}/, hint: "GITHUB_TOKEN" },
  { re: /\bxox[bp]-[A-Za-z0-9-]{10,}/, hint: "SLACK_TOKEN" },
  { re: /\bAKIA[0-9A-Z]{16}\b/, hint: "AWS_ACCESS_KEY_ID" },
  { re: /\bAIza[0-9A-Za-z_-]{35}/, hint: "GOOGLE_API_KEY" },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, hint: "AUTH_TOKEN" },
];

/** Shorter values are too likely to match ordinary words. */
const MIN_VAULT_LEN = 8;

/** The name to offer when the user stores the pasted text, or null when the text looks harmless. */
export function looksLikeSecret(text: string, vault: readonly EnvEntry[] = []): { name_hint: string } | null {
  for (const e of vault) if (e.value.length >= MIN_VAULT_LEN && text.includes(e.value)) return { name_hint: e.name };
  for (const p of PATTERNS) if (p.re.test(text)) return { name_hint: p.hint };
  return null;
}

/** A value that looks live: the portal asks for a second confirm. */
export function looksProduction(value: string): boolean {
  return /^(sk|rk|pk)_live_/.test(value.trim());
}
