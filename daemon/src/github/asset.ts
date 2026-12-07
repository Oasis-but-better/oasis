// `gh.asset`: an image from GitHub for the app's Markdown views, read with the Mac's gh sign-in. Repo files go
// through `gh api .../contents` with the raw media type; attachments through a fetch that carries `gh auth token`.
// The token stays in this process: it is never returned, logged or put in an error. GitHub hosts only.

import type { GhAsset } from "../contract/index.ts";
import type { Runner } from "../cli/runner.ts";

/** Largest image `gh.asset` returns. */
export const ASSET_MAX_BYTES = 10 * 1024 * 1024;
/** Ref/path splits tried for a blob URL whose ref may hold slashes (`blob/feat/x/img.png`). */
const MAX_SPLITS = 6;
const MAX_REDIRECTS = 5;

export type AssetPlan =
  /** A repo file: `gh api repos/<repo>/contents/<path>?ref=<ref>`, each candidate split in turn until one is found. */
  | { kind: "contents"; repo: string; candidates: { ref: string; path: string }[] }
  /** Any other GitHub URL, fetched; `auth` sends the gh token. */
  | { kind: "fetch"; url: string; auth: boolean };

export function isAllowedHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "github.com" || h.endsWith(".githubusercontent.com");
}

/** Hosts that get the token: GitHub itself and the signed private image host. */
function wantsAuth(host: string): boolean {
  const h = host.toLowerCase();
  return h === "github.com" || h === "private-user-images.githubusercontent.com";
}

function splits(owner: string, name: string, rest: string[]): AssetPlan {
  const candidates: { ref: string; path: string }[] = [];
  for (let k = 1; k < rest.length && k <= MAX_SPLITS; k++) {
    candidates.push({ ref: rest.slice(0, k).map(decodeURIComponent).join("/"), path: rest.slice(k).join("/") });
  }
  if (candidates.length === 0) throw new Error("not a file URL");
  return { kind: "contents", repo: `${owner}/${name}`, candidates };
}

/** Where to read `url` from. Throws on a non-https URL or a host outside GitHub. */
export function planAsset(raw: string): AssetPlan {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error("not a URL"); }
  if (u.protocol !== "https:") throw new Error("only https URLs");
  if (!isAllowedHost(u.hostname)) throw new Error(`host not allowed: ${u.hostname}`);
  if (u.port !== "") throw new Error("explicit ports not allowed");
  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split("/").filter(Boolean);
  if (host === "github.com" && seg.length >= 5 && (seg[2] === "blob" || seg[2] === "raw")) {
    return splits(seg[0] as string, seg[1] as string, seg.slice(3));
  }
  if (host === "raw.githubusercontent.com" && seg.length >= 4) {
    return splits(seg[0] as string, seg[1] as string, seg.slice(2));
  }
  return { kind: "fetch", url: u.toString(), auth: wantsAuth(host) };
}

/** The image type from the first bytes, else from an `image/*` header. SVG is refused: the app cannot draw it. */
export function imageMime(bytes: Buffer, header?: string | null): string | undefined {
  const b = bytes;
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  if (b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp" && /^(heic|heix|mif1|avif)/.test(b.subarray(8, 12).toString("latin1"))) {
    return b.subarray(8, 12).toString("latin1") === "avif" ? "image/avif" : "image/heic";
  }
  const h = header?.split(";")[0]?.trim().toLowerCase();
  return h && h.startsWith("image/") && !h.includes("svg") ? h : undefined;
}

export type Fetch = (url: string, init: { headers: Record<string, string>; redirect: "manual"; signal?: AbortSignal }) => Promise<Response>;

/** A repo path with no encoded `/` or `\\` and no `.` or `..` segment, in raw or decoded form. */
function safeRepoPath(path: string): boolean {
  let decoded: string;
  try { decoded = decodeURIComponent(path); } catch { return false; }
  if (decoded.includes("\\") || decoded.split("/").length !== path.split("/").length) return false;
  return !decoded.split("/").some((p) => p === "." || p === "..");
}

export class AssetReader {
  constructor(private readonly deps: { runner: Runner; fetch?: Fetch }) {}

  async read(url: string): Promise<GhAsset> {
    const plan = planAsset(url);
    const bytes = plan.kind === "contents" ? await this.contents(plan) : await this.fetchUrl(plan.url, plan.auth);
    const mime = imageMime(bytes.data, bytes.type);
    if (!mime) throw new Error("not an image");
    return { url, mime, size: bytes.data.length, data: bytes.data.toString("base64") };
  }

  private async contents(plan: Extract<AssetPlan, { kind: "contents" }>): Promise<{ data: Buffer; type?: string }> {
    for (const c of plan.candidates) {
      if (!safeRepoPath(c.path)) throw new Error("bad path");
      const endpoint = `repos/${plan.repo}/contents/${c.path}?ref=${encodeURIComponent(c.ref)}`;
      const r = await this.deps.runner.run("gh", ["api", "-H", "Accept: application/vnd.github.raw", endpoint], {
        binary: true, maxBytes: ASSET_MAX_BYTES, timeoutMs: 60_000,
      });
      if (r.code === 0) return { data: Buffer.from(r.stdout, "base64") };
      if (r.stderr.includes("too large")) throw new Error("image over 10 MB");
      if (r.notFound) throw new Error("gh is not installed");
      if (!/HTTP 404|Not Found/i.test(r.stderr)) throw new Error(`gh api failed: ${r.stderr.trim().slice(0, 200)}`);
    }
    throw new Error("file not found on GitHub");
  }

  private async token(): Promise<string> {
    const r = await this.deps.runner.run("gh", ["auth", "token"], { timeoutMs: 10_000 });
    const t = r.stdout.trim();
    if (r.code !== 0 || !t) throw new Error("gh is not signed in");
    return t;
  }

  private async fetchUrl(start: string, auth: boolean): Promise<{ data: Buffer; type?: string }> {
    const fetchFn = this.deps.fetch ?? (globalThis.fetch as unknown as Fetch);
    const token = auth ? await this.token() : undefined;
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const host = new URL(url).hostname;
      const headers: Record<string, string> = { Accept: "image/*" };
      if (token && wantsAuth(host)) headers.Authorization = `token ${token}`;
      let res: Response;
      try {
        res = await fetchFn(url, { headers, redirect: "manual", signal: AbortSignal.timeout(60_000) });
      } catch {
        throw new Error("image fetch failed");
      }
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new Error(`image fetch failed (${res.status})`);
        const next = new URL(loc, url);
        if (next.protocol !== "https:" || !isAllowedHost(next.hostname)) throw new Error(`redirect to a host not allowed: ${next.hostname}`);
        url = next.toString();
        continue;
      }
      if (!res.ok) throw new Error(`image fetch failed (${res.status})`);
      const len = Number(res.headers.get("content-length") ?? "0");
      if (len > ASSET_MAX_BYTES) throw new Error("image over 10 MB");
      const data = await readCapped(res);
      return { data, type: res.headers.get("content-type") ?? undefined };
    }
    throw new Error("too many redirects");
  }
}

async function readCapped(res: Response): Promise<Buffer> {
  if (!res.body) return Buffer.from(await res.arrayBuffer());
  const reader = res.body.getReader();
  const parts: Buffer[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > ASSET_MAX_BYTES) {
      await reader.cancel();
      throw new Error("image over 10 MB");
    }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}
