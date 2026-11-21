// web_search (SearXNG on localhost) and web_fetch (HTTP plus Mozilla Readability to Markdown).

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import { Agent, fetch as undiciFetch } from "undici";

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

import type { LeadTool } from "../core/index.ts";
import { asObj, clip, fail, firstLine, guarded, InputError, int, ok, reqStr } from "./util.ts";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
/** Resolve a host name to addresses. Injectable so tests use no DNS. */
export type Resolver = (host: string) => Promise<string[]>;

export const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

export const DEFAULT_SEARXNG_URL = "http://127.0.0.1:8888";
const MAX_BODY_BYTES = 2_000_000;
const MAX_MARKDOWN = 60_000;
const MAX_REDIRECTS = 5;

// ---- address checks ----

/** True for loopback, private, link-local, CGNAT, multicast, unspecified and metadata addresses. */
export function isPrivateAddress(addr: string): boolean {
  let a = addr.toLowerCase();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const v4mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (v4mapped) a = v4mapped[1] as string;
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1] as string, 16);
    const lo = parseInt(mappedHex[2] as string, 16);
    a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  const kind = isIP(a);
  if (kind === 4) {
    const [p, q] = a.split(".").map(Number) as [number, number];
    return (
      p === 0 || p === 10 || p === 127 || p >= 224 ||
      (p === 100 && q >= 64 && q <= 127) ||
      (p === 169 && q === 254) ||
      (p === 172 && q >= 16 && q <= 31) ||
      (p === 192 && q === 168) ||
      (p === 192 && q === 0) ||
      (p === 198 && (q === 18 || q === 19))
    );
  }
  if (kind === 6) {
    return (
      a === "::" || a === "::1" ||
      a.startsWith("fc") || a.startsWith("fd") || // unique local
      /^fe[89ab]/.test(a) || // link-local
      a.startsWith("ff") || // multicast
      a.startsWith("64:ff9b:") // NAT64 can reach private v4
    );
  }
  return true; // not an address: refuse
}

function parseHttp(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new InputError(`not a URL: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new InputError("only http and https URLs are allowed");
  if (u.username || u.password) throw new InputError("URLs with credentials are not allowed");
  return u;
}

export interface FetchGuard {
  resolve: Resolver;
  /** The SearXNG origin is the one private address web_fetch may reach. */
  allowOrigin?: string;
}

/**
 * Refuse a URL whose host is, or resolves to, a private or loopback address.
 * Returns the vetted addresses (empty for the allowed origin: connect normally there).
 * A caller that fetches must connect to one of these, not resolve again (DNS rebinding).
 */
export async function assertPublicUrl(u: URL, g: FetchGuard): Promise<string[]> {
  if (g.allowOrigin && u.origin === new URL(g.allowOrigin).origin) return [];
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new InputError(`blocked: ${host} is a local address`);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new InputError(`blocked: ${host} is a private address`);
    return [host];
  }
  // Decimal, hex and octal IPv4 forms the URL parser already normalizes; any other numeric host is refused.
  if (/^[0-9.x]+$/i.test(host)) throw new InputError(`blocked: ${host} looks like a raw address`);
  const addrs = await g.resolve(host);
  if (addrs.length === 0) throw new InputError(`could not resolve ${host}`);
  for (const a of addrs) if (isPrivateAddress(a)) throw new InputError(`blocked: ${host} resolves to a private address (${a})`);
  return addrs;
}

/** A `lookup` for undici's connector that answers only the vetted address. */
export function pinnedLookup(address: string) {
  const family = isIP(address) === 6 ? 6 : 4;
  return (_host: string, opts: { all?: boolean } | undefined, cb: (err: Error | null, a: unknown, f?: number) => void): void => {
    if (opts && opts.all) cb(null, [{ address, family }]);
    else cb(null, address, family);
  };
}

/** Makes the fetch dispatcher for one hop. Default: an undici Agent that can only connect to `address`. */
export type Pin = (address: string) => unknown;

export const defaultPin: Pin = (address) => new Agent({ connect: { lookup: pinnedLookup(address) as never } });

// ---- HTML to Markdown ----

interface Node_ {
  nodeType: number;
  nodeName: string;
  textContent: string | null;
  childNodes: ArrayLike<Node_>;
  getAttribute?(n: string): string | null;
}

const BLOCK = new Set(["p", "div", "section", "article", "header", "footer", "main", "figure", "figcaption", "table", "tr", "dl", "details", "summary"]);

export function htmlToMarkdown(root: Node_): string {
  const out: string[] = [];
  const push = (s: string) => out.push(s);
  const inline = (n: Node_): string => {
    if (n.nodeType === 3) return (n.textContent ?? "").replace(/\s+/g, " ");
    if (n.nodeType !== 1) return "";
    const name = n.nodeName.toLowerCase();
    const kids = Array.from(n.childNodes).map(inline).join("");
    switch (name) {
      case "a": {
        const href = n.getAttribute?.("href");
        return href && /^https?:/i.test(href) && kids.trim() ? `[${kids.trim()}](${href})` : kids;
      }
      case "strong": case "b": return kids.trim() ? `**${kids.trim()}**` : "";
      case "em": case "i": return kids.trim() ? `*${kids.trim()}*` : "";
      case "code": return kids ? `\`${kids}\`` : "";
      case "br": return "\n";
      case "img": return n.getAttribute?.("alt") ? `![${n.getAttribute("alt")}]` : "";
      case "script": case "style": case "noscript": return "";
      default: return kids;
    }
  };
  const block = (n: Node_, depth: number): void => {
    if (n.nodeType === 3) {
      const t = (n.textContent ?? "").replace(/\s+/g, " ").trim();
      if (t) push(`${t}\n\n`);
      return;
    }
    if (n.nodeType !== 1) return;
    const name = n.nodeName.toLowerCase();
    if (name === "script" || name === "style" || name === "noscript") return;
    if (/^h[1-6]$/.test(name)) {
      const t = inline(n).replace(/\s+/g, " ").trim();
      if (t) push(`${"#".repeat(Number(name[1]))} ${t}\n\n`);
    } else if (name === "p") {
      const t = inline(n).trim();
      if (t) push(`${t}\n\n`);
    } else if (name === "pre") {
      push(`\`\`\`\n${(n.textContent ?? "").replace(/\n$/, "")}\n\`\`\`\n\n`);
    } else if (name === "ul" || name === "ol") {
      let i = 1;
      for (const li of Array.from(n.childNodes)) {
        if (li.nodeName.toLowerCase() !== "li") continue;
        const sub: Node_[] = [];
        const text = Array.from(li.childNodes).filter((c) => {
          const cn = c.nodeName.toLowerCase();
          if (cn === "ul" || cn === "ol") {
            sub.push(c);
            return false;
          }
          return true;
        }).map(inline).join("").replace(/\s+/g, " ").trim();
        push(`${"  ".repeat(depth)}${name === "ol" ? `${i++}.` : "-"} ${text}\n`);
        for (const s of sub) block(s, depth + 1);
      }
      if (depth === 0) push("\n");
    } else if (name === "blockquote") {
      const t = inline(n).replace(/\s+/g, " ").trim();
      if (t) push(`> ${t}\n\n`);
    } else if (name === "tr") {
      const cells = Array.from(n.childNodes).filter((c) => /^(td|th)$/i.test(c.nodeName)).map((c) => inline(c).replace(/\s+/g, " ").trim());
      if (cells.length) push(`| ${cells.join(" | ")} |\n`);
    } else if (name === "table") {
      for (const c of Array.from(n.childNodes)) block(c, depth);
      push("\n");
    } else if (name === "hr") {
      push("---\n\n");
    } else if (BLOCK.has(name) || name === "body" || name === "html" || name === "thead" || name === "tbody") {
      for (const c of Array.from(n.childNodes)) block(c, depth);
    } else {
      const t = inline(n).replace(/\s+/g, " ").trim();
      if (t) push(`${t}\n\n`);
    }
  };
  block(root, 0);
  return out.join("").replace(/\n{3,}/g, "\n\n").trim();
}

export interface Page {
  title: string;
  markdown: string;
  /** True when the page had almost no readable text: it probably needs JavaScript or a sign-in. */
  thin: boolean;
}

export function readablePage(html: string, url: string): Page {
  const { document } = parseHTML(html);
  // Readability resolves relative links against the document URL.
  try {
    const base = document.createElement("base");
    base.setAttribute("href", url);
    document.head?.appendChild(base);
  } catch {
    // A page without a head is fine.
  }
  const title = (document.title ?? "").trim();
  const article = new Readability(document as unknown as Document, { charThreshold: 100 }).parse();
  let md = "";
  if (article?.content) {
    const { document: d2 } = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`);
    md = htmlToMarkdown(d2.body as unknown as Node_);
  }
  if (md.length < 200 && document.body) md = htmlToMarkdown(document.body as unknown as Node_);
  return { title: article?.title?.trim() || title, markdown: md, thin: md.replace(/\s/g, "").length < 200 };
}

// ---- tools ----

async function readCapped(res: Response, max: number): Promise<{ text: string; cut: boolean }> {
  if (!res.body) return { text: await res.text(), cut: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) {
      chunks.push(value.subarray(0, value.byteLength - (n - max)));
      cut = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString("utf8"), cut };
}

export interface WebDeps {
  fetch?: Fetch;
  /** Builds the per-hop dispatcher that pins the connection to the vetted IP. Tests inject a recorder. */
  pin?: Pin;
  resolve?: Resolver;
  searxngUrl?: string;
}

export function createWebFetchTool(deps: WebDeps = {}): LeadTool {
  const doFetch: Fetch = deps.fetch ?? ((u, i) => undiciFetch(u, i as never) as unknown as Promise<Response>);
  const pin = deps.pin ?? defaultPin;
  const guard: FetchGuard = { resolve: deps.resolve ?? defaultResolver, allowOrigin: deps.searxngUrl ?? DEFAULT_SEARXNG_URL };
  return {
    name: "web_fetch",
    description:
      "Fetch a web page (http or https) and return its main content as Markdown. Private and local addresses are blocked. " +
      "If the result says the page needs JavaScript or a sign-in, use browser_navigate instead.",
    effect: "readOnly",
    schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    run: (input, ctx) =>
      guarded(async () => {
        let u = parseHttp(reqStr(asObj(input), "url", 2000));
        let res: Response | undefined;
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          const vetted = await assertPublicUrl(u, guard);
          // Connect only to the address we checked. A host that answers again with another IP gets nothing.
          const dispatcher = vetted[0] ? pin(vetted[0]) : undefined;
          res = await doFetch(u.toString(), {
            ...(dispatcher ? { dispatcher } : {}),
            redirect: "manual",
            signal: ctx.signal ?? AbortSignal.timeout(20_000),
            headers: { accept: "text/html,application/xhtml+xml,text/plain;q=0.8,*/*;q=0.1", "user-agent": "Mozilla/5.0 (compatible; Oasis/0.1)" },
          });
          if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
            u = parseHttp(new URL(res.headers.get("location") as string, u).toString());
            res = undefined;
            continue;
          }
          break;
        }
        if (!res) throw new InputError("too many redirects");
        if (!res.ok) return fail(`HTTP ${res.status} for ${u.toString()}`);
        const type = (res.headers.get("content-type") ?? "").toLowerCase();
        const len = Number(res.headers.get("content-length") ?? 0);
        if (len > MAX_BODY_BYTES * 5) return fail(`page too large: ${len} bytes`);
        if (type && !/(text\/|html|xml|json)/.test(type)) return fail(`not a text page: ${type}`);
        const { text, cut } = await readCapped(res, MAX_BODY_BYTES);
        if (/json|text\/plain/.test(type) && !/html/.test(type)) {
          return ok(`Fetched ${u.hostname}`, clip(text, MAX_MARKDOWN));
        }
        const page = readablePage(text, u.toString());
        const note = page.thin ? "\n\n[Little readable text: the page may need JavaScript or a sign-in. Try browser_navigate.]" : "";
        const head = page.title ? `# ${page.title}\n\nSource: ${u.toString()}\n\n` : `Source: ${u.toString()}\n\n`;
        const tail = cut ? "\n\n[page cut at 2 MB]" : "";
        return ok(`Fetched ${u.hostname}${page.title ? `: ${firstLine(page.title, 80)}` : ""}`, clip(head + page.markdown, MAX_MARKDOWN) + tail + note);
      }),
  };
}

interface SearxResult {
  title?: string;
  url?: string;
  content?: string;
}

export function createWebSearchTool(deps: WebDeps = {}): LeadTool {
  const doFetch: Fetch = deps.fetch ?? ((u, i) => fetch(u, i));
  const base = (deps.searxngUrl ?? DEFAULT_SEARXNG_URL).replace(/\/+$/, "");
  return {
    name: "web_search",
    description: "Search the web through the local SearXNG. Returns titles, URLs and snippets. Fetch a result with web_fetch.",
    effect: "readOnly",
    schema: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "integer", description: "Results to return, default 8, max 20." } },
      required: ["query"],
    },
    run: (input, ctx) =>
      guarded(async () => {
        const o = asObj(input);
        const query = reqStr(o, "query", 500);
        const limit = int(o, "limit", { optional: true, min: 1, max: 20 }) ?? 8;
        let res: Response;
        try {
          res = await doFetch(`${base}/search?${new URLSearchParams({ q: query, format: "json" })}`, {
            signal: ctx.signal ?? AbortSignal.timeout(15_000),
            headers: { accept: "application/json" },
          });
        } catch {
          return fail(`SearXNG is not reachable at ${base}. Run \`oasis setup\` to start it.`);
        }
        if (!res.ok) return fail(`SearXNG answered HTTP ${res.status} (is the json format enabled in its settings?)`);
        let body: { results?: SearxResult[] };
        try {
          body = (await res.json()) as { results?: SearxResult[] };
        } catch {
          return fail("SearXNG did not return JSON");
        }
        const rows = (body.results ?? []).filter((r) => r.url && r.title).slice(0, limit);
        if (!rows.length) return ok(`No results for "${query}"`, "No results");
        const text = rows
          .map((r, i) => `${i + 1}. ${(r.title as string).trim()}\n   ${r.url}\n   ${firstLine((r.content ?? "").replace(/\s+/g, " "), 300)}`)
          .join("\n");
        return ok(`${rows.length} results for "${query}"`, text);
      }),
  };
}
