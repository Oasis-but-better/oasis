// Replace known secret values and common secret shapes with [redacted] before anything is stored.

export const REDACTED = "[redacted]";

const SHAPES: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}/g, // OpenAI, DeepSeek, Anthropic style
  /\bgsk_[A-Za-z0-9]{8,}/g, // Groq
  /\bgh[pousr]_[A-Za-z0-9]{8,}/g, // GitHub personal, OAuth, user, server, refresh tokens
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
];

// Bearer <token>: only token-like values (16+ chars, no spaces, a digit or a base64/JWT character).
const BEARER = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{16,})/gi;
const tokenLike = (t: string): boolean => /\d/.test(t) || /[._+/=]/.test(t);

// x-api-key: value
const API_KEY_HEADER = /(\bx-api-key\s*[:=]\s*)["']?[^\s"',}]+["']?/gi;

// password=value, password: value, "password":"value" (also DB_PASSWORD=...)
const PASSWORD_QUOTED = /(\w*password["']?\s*[:=]\s*)(["'])[^"']*\2/gi;
const PASSWORD_BARE = /(\w*password\s*[:=]\s*)(?!\[redacted\])[^\s"'&,;}]+/gi;

// scheme://user:password@host. The password may hold "@" or "/", so it runs to the last "@" of the token.
const URL_CREDS = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):(\S+)@/gi;

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redact(text: string, knownSecrets: readonly string[] = []): string {
  let out = text;
  // Longest first so a secret that contains another is replaced whole.
  const secrets = [...new Set(knownSecrets)].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
  for (const s of secrets) out = out.replace(new RegExp(escape(s), "g"), REDACTED);
  for (const re of SHAPES) out = out.replace(re, REDACTED);
  out = out.replace(API_KEY_HEADER, `$1${REDACTED}`);
  out = out.replace(PASSWORD_QUOTED, `$1$2${REDACTED}$2`);
  out = out.replace(PASSWORD_BARE, `$1${REDACTED}`);
  out = out.replace(BEARER, (m, pre: string, tok: string) => (tokenLike(tok) ? `${pre}${REDACTED}` : m));
  // A port followed by a path ("host:8080/p?x=a@b") is not a password.
  out = out.replace(URL_CREDS, (m, head: string, pw: string) => (/^\d+\//.test(pw) ? m : `${head}:${REDACTED}@`));
  return out;
}

/** Redact every string inside a JSON-like value. Object keys are left alone. */
export function redactDeep<T>(value: T, knownSecrets: readonly string[] = []): T {
  if (typeof value === "string") return redact(value, knownSecrets) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, knownSecrets)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, knownSecrets);
    return out as T;
  }
  return value;
}
