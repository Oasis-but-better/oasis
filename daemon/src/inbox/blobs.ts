// Content-addressed attachment store: <data>/inbox-blobs/<ab>/<sha256>, written once, never changed.
// Attachment paths are checked here: realpath inside the workspace folder or the run's out dir.

import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { ATTACHMENT_LIMITS, BLOB_CHUNK_BYTES } from "../contract/index.ts";

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".svg": "image/svg+xml", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json",
  ".csv": "text/csv", ".html": "text/html", ".log": "text/plain",
};

export const mimeOf = (name: string): string => MIME[extname(name).toLowerCase()] ?? "application/octet-stream";

export const BLOB_UNREFERENCED_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Rejects `.`, `..`, empty, and slash/NUL-containing attachment names. */
export function safeAttachmentName(name: string): string {
  const t = name.trim();
  if (!t || t === "." || t === ".." || name.includes("/") || name.includes("\\") || name.includes("\0") || name.length > 255) {
    throw new Error("invalid_attachment_name");
  }
  return name;
}

/** Width and height of a PNG, JPEG or GIF; undefined for anything else. */
export function imageSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString("ascii", 12, 16) === "IHDR") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 10 && buf.toString("ascii", 0, 3) === "GIF") return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1]!;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

export interface BlobInfo {
  sha256: string;
  name: string;
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
}

export class BlobStore {
  readonly root: string;

  constructor(dataDir: string) {
    this.root = join(dataDir, "inbox-blobs");
    mkdirSync(this.root, { recursive: true });
  }

  pathOf(sha256: string): string {
    return join(this.root, sha256.slice(0, 2), sha256);
  }

  has(sha256: string): boolean {
    return existsSync(this.pathOf(sha256));
  }

  /**
   * Copies a file already checked by `resolveAttachment`. Writing the same content twice keeps the first copy.
   * The file is opened once, not following a symlink, and its type and size are checked on that handle, so a swap
   * after the check cannot change what is read. Errors: `attachment_outside_workspace`, `attachment_too_large`.
   */
  put(file: string, name = basename(file)): BlobInfo {
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      throw new Error("attachment_outside_workspace");
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error("attachment_outside_workspace");
      if (st.size > ATTACHMENT_LIMITS.bytes) throw new Error("attachment_too_large");
      const data = Buffer.alloc(st.size);
      let got = 0;
      while (got < data.length) {
        const n = readSync(fd, data, got, data.length - got, got);
        if (n === 0) break;
        got += n;
      }
      return this.putBytes(data.subarray(0, got), name);
    } finally {
      closeSync(fd);
    }
  }

  putBytes(data: Buffer, name: string): BlobInfo {
    const clean = safeAttachmentName(basename(name));
    const sha256 = createHash("sha256").update(data).digest("hex");
    const dest = this.pathOf(sha256);
    if (!existsSync(dest)) {
      mkdirSync(join(this.root, sha256.slice(0, 2)), { recursive: true });
      const tmp = `${dest}.${process.pid}.tmp`;
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, dest);
      chmodSync(dest, 0o600);
    } else {
      // Refresh mtime so a re-uploaded blob is not swept by 24h unreferenced-blob pruning.
      const now = new Date();
      try { utimesSync(dest, now, now); } catch { /* ignore */ }
    }
    const mime = MIME[extname(clean).toLowerCase()] ?? "application/octet-stream";
    const size = mime.startsWith("image/") ? imageSize(data) : undefined;
    return { sha256, name: clean, mime, bytes: data.length, ...(size ?? {}) };
  }

  /** Metadata for a blob already in the store. Throws `unknown_blob` when missing or `invalid_attachment_name` when bad. */
  info(sha256: string, name = sha256.slice(0, 12)): BlobInfo {
    const clean = safeAttachmentName(name);
    const dest = this.pathOf(sha256);
    if (!existsSync(dest)) throw new Error("unknown_blob");
    const bytes = statSync(dest).size;
    const mime = MIME[extname(clean).toLowerCase()] ?? "application/octet-stream";
    let size: { width: number; height: number } | undefined;
    if (mime.startsWith("image/") && bytes > 0) {
      const head = Buffer.alloc(Math.min(bytes, 65_536));
      const fd = openSync(dest, "r");
      try {
        const n = readSync(fd, head, 0, head.length, 0);
        size = imageSize(head.subarray(0, n));
      } finally {
        closeSync(fd);
      }
    }
    return { sha256, name: clean, mime, bytes, ...(size ?? {}) };
  }

  /** Removes unreferenced blob files older than `maxAgeMs`. Returns the count removed. */
  pruneUnreferenced(referenced: ReadonlySet<string>, maxAgeMs = BLOB_UNREFERENCED_MAX_AGE_MS, nowMs = Date.now()): number {
    if (!existsSync(this.root)) return 0;
    let removed = 0;
    for (const sub of readdirSync(this.root, { withFileTypes: true })) {
      if (!sub.isDirectory() || !/^[0-9a-f]{2}$/.test(sub.name)) continue;
      const dir = join(this.root, sub.name);
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(entry.name)) continue;
        if (referenced.has(entry.name)) continue;
        const p = join(dir, entry.name);
        try {
          if (nowMs - statSync(p).mtimeMs > maxAgeMs) {
            unlinkSync(p);
            removed++;
          }
        } catch { /* ignore concurrent removal */ }
      }
    }
    return removed;
  }

  /** One chunk of at most `BLOB_CHUNK_BYTES` (512 KiB). */
  readChunk(sha256: string, offset: number): { data: Buffer; bytes: number; eof: boolean } {
    const path = this.pathOf(sha256);
    const bytes = statSync(path).size;
    const len = Math.max(0, Math.min(BLOB_CHUNK_BYTES, bytes - offset));
    const buf = Buffer.alloc(len);
    const fd = openSync(path, "r");
    try {
      if (len > 0) readSync(fd, buf, 0, len, offset);
    } finally {
      closeSync(fd);
    }
    return { data: buf, bytes, eof: offset + len >= bytes };
  }
}

/**
 * The real path of an attachment, or an error whose message is the code:
 * `attachment_outside_workspace` (not inside one of the roots, or not a file), `attachment_too_large`.
 * A relative path is taken from the first root.
 */
export function resolveAttachment(path: string, roots: readonly string[]): string {
  const real = (p: string): string | undefined => {
    try { return realpathSync(p); } catch { return undefined; }
  };
  const abs = isAbsolute(path) ? path : resolve(roots[0] ?? ".", path);
  const file = real(abs);
  const inside = file !== undefined && roots.some((r) => {
    const root = real(r);
    return root !== undefined && (file === root || file.startsWith(root + sep));
  });
  if (!file || !inside) throw new Error("attachment_outside_workspace");
  const st = statSync(file);
  if (!st.isFile()) throw new Error("attachment_outside_workspace");
  if (st.size > ATTACHMENT_LIMITS.bytes) throw new Error("attachment_too_large");
  return file;
}

/**
 * Rewrites `![alt](<attached path>)` to `![alt](oasis-blob:<sha256>)`. `bySource` maps each path as the agent wrote it,
 * and its real path, to a blob. Returns the body and the blobs it used.
 */
export function rewriteImages(markdown: string, bySource: Map<string, string>, cwd?: string): { body: string; used: Set<string> } {
  const used = new Set<string>();
  const body = markdown.replace(/!\[([^\]]*)\]\(\s*<?([^)>]+?)>?\s*\)/g, (whole, alt: string, src: string) => {
    const key = bySource.has(src) ? src : cwd && !isAbsolute(src) ? resolve(cwd, src) : src;
    const sha = bySource.get(key);
    if (!sha) return whole;
    used.add(sha);
    return `![${alt}](oasis-blob:${sha})`;
  });
  return { body, used };
}
