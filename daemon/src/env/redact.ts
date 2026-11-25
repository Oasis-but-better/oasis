// Scrub vault values from text: the value and its base64, base64url, URL-encoded and hex forms become [NAME].
// Store-level scrubbing (`[redacted]`) uses `valueForms` through the daemon's knownSecrets.

export interface EnvEntry {
  name: string;
  value: string;
}

const MIN_LEN = 4;

/** Every form a value can take in output: raw, base64 (padded, unpadded), base64url, URL-encoded, hex (both cases). */
export function valueForms(value: string): string[] {
  if (value.length < MIN_LEN) return [];
  const buf = Buffer.from(value, "utf8");
  const b64 = buf.toString("base64");
  const forms = [
    value,
    b64,
    b64.replace(/=+$/, ""),
    buf.toString("base64url"),
    encodeURIComponent(value),
    buf.toString("hex"),
    buf.toString("hex").toUpperCase(),
  ];
  return [...new Set(forms)].filter((f) => f.length >= MIN_LEN);
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Build a scrubber for a set of entries. Longest form first, so a form that contains another is replaced whole. */
export function makeRedactor(entries: readonly EnvEntry[]): (text: string) => string {
  const byForm = new Map<string, string>();
  const forms: string[] = [];
  for (const e of entries) {
    for (const form of valueForms(e.value)) {
      if (byForm.has(form)) continue;
      byForm.set(form, e.name);
      forms.push(form);
    }
  }
  if (forms.length === 0) return (t) => t;
  forms.sort((a, b) => b.length - a.length);
  const re = new RegExp(forms.map(escape).join("|"), "g");
  return (text) => text.replace(re, (m) => `[${byForm.get(m) ?? "REDACTED"}]`);
}

export function redact(text: string, entries: readonly EnvEntry[]): string {
  return makeRedactor(entries)(text);
}
