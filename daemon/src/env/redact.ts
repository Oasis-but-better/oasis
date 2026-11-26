// Scrub vault values from text: every form a value can take in output becomes [NAME] (`valueForms`).
// Store-level scrubbing (`[redacted]`) uses `valueForms` through the daemon's knownSecrets. Only secret-kind values
// are scrubbed: a config value (`http://localhost:8000`) stays readable. Docs: daemon/environment.md, "Run profiles".

export interface EnvEntry {
  name: string;
  value: string;
}

/** A secret is at least this long (`env.set` refuses a shorter one); a shorter form would match ordinary words. */
export const MIN_SECRET_LEN = 8;

/**
 * The base64 characters fully set by `buf` when it sits at byte offset `k` (0, 1, 2) of a longer base64 stream.
 * A value inside a larger encoded blob (a header, a JSON field, a PEM body) shows only these characters.
 */
function base64At(buf: Buffer, k: number, url: boolean): string {
  const enc = Buffer.concat([Buffer.alloc(k), buf]).toString(url ? "base64url" : "base64");
  const first = Math.ceil((8 * k) / 6);
  const last = Math.floor((8 * (k + buf.length)) / 6); // exclusive
  return enc.slice(first, last);
}

/**
 * A line of a multi-line value worth scrubbing on its own. Structure lines are left alone, so they are not scrubbed in
 * every log: PEM armor (`-----BEGIN PRIVATE KEY-----`), JSON punctuation, and a JSON field whose value is a plain word
 * (`"type": "service_account",`).
 */
function secretLine(line: string): boolean {
  const t = line.trim();
  if (/^-----[A-Z0-9 ]+-----$/.test(t)) return false;
  if (/^[\s{}[\],:]*$/.test(t)) return false;
  if (/^"[^"]*"\s*:\s*("[A-Za-z_ -]*"|true|false|null)\s*,?$/.test(t)) return false;
  return true;
}

/**
 * Every form a value can take in output: raw; each line of a multi-line value; JSON-escaped; base64 (padded,
 * unpadded, and the inner characters at each of the 3 byte offsets of a longer stream), the same in base64url;
 * URL-encoded; hex (both cases). Forms shorter than `MIN_SECRET_LEN` are dropped.
 */
export function valueForms(value: string): string[] {
  if (value.length < MIN_SECRET_LEN) return [];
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
    JSON.stringify(value).slice(1, -1),
  ];
  for (const k of [0, 1, 2]) forms.push(base64At(buf, k, false), base64At(buf, k, true));
  if (/[\r\n]/.test(value)) {
    for (const line of value.split(/\r?\n/)) if (secretLine(line)) forms.push(line, line.trim());
  }
  return [...new Set(forms)].filter((f) => f.length >= MIN_SECRET_LEN);
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Compiled {
  re: RegExp | null;
  byForm: Map<string, string>;
  /** The longest form: a stream holds back one char less than this. */
  longest: number;
}

function compile(entries: readonly EnvEntry[]): Compiled {
  const byForm = new Map<string, string>();
  const forms: string[] = [];
  for (const e of entries) {
    for (const form of valueForms(e.value)) {
      if (byForm.has(form)) continue;
      byForm.set(form, e.name);
      forms.push(form);
    }
  }
  if (forms.length === 0) return { re: null, byForm, longest: 0 };
  // Longest first, so a form that contains another is replaced whole.
  forms.sort((a, b) => b.length - a.length);
  return { re: new RegExp(forms.map(escape).join("|"), "g"), byForm, longest: forms[0]!.length };
}

/** Build a scrubber for a set of entries. */
export function makeRedactor(entries: readonly EnvEntry[]): (text: string) => string {
  const { re, byForm } = compile(entries);
  if (!re) return (t) => t;
  return (text) => text.replace(re, (m) => `[${byForm.get(m) ?? "REDACTED"}]`);
}

export function redact(text: string, entries: readonly EnvEntry[]): string {
  return makeRedactor(entries)(text);
}

export interface StreamRedactor {
  /** Scrubbed text that is safe to send now. The last `longest - 1` chars stay back until more data or `end`. */
  push(chunk: string): string;
  /** The rest, scrubbed. */
  end(): string;
}

/**
 * A scrubber for a stream: a value split across chunks (or lines) is still replaced. Text is held back only as long
 * as a form could still be completing.
 */
export function makeStreamRedactor(entries: readonly EnvEntry[]): StreamRedactor {
  const { re, byForm, longest } = compile(entries);
  let buf = "";
  const label = (m: string) => `[${byForm.get(m) ?? "REDACTED"}]`;
  if (!re) return { push: (c) => c, end: () => "" };
  return {
    push(chunk) {
      buf += chunk;
      // A match that starts before `cut` has all its characters here already (every form is at most `longest`).
      const cut = buf.length - (longest - 1);
      if (cut <= 0) return "";
      let out = "";
      let pos = 0;
      re.lastIndex = 0;
      for (let m = re.exec(buf); m !== null; m = re.exec(buf)) {
        if (m.index >= cut) break;
        out += buf.slice(pos, m.index) + label(m[0]);
        pos = m.index + m[0].length;
      }
      const keep = Math.max(pos, cut);
      out += buf.slice(pos, keep);
      buf = buf.slice(keep);
      return out;
    },
    end() {
      const rest = buf.replace(re, label);
      buf = "";
      return rest;
    },
  };
}
