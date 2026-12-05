import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BlobStore, imageSize, mimeOf, resolveAttachment, rewriteImages } from "./blobs.ts";

let dir: string;
let blobs: BlobStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "oasis-blobs-"));
  blobs = new BlobStore(join(dir, "data"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const fixture = (n: string) => readFileSync(new URL(`../agents/fixtures/${n}`, import.meta.url));

describe("BlobStore", () => {
  it("stores by sha256 once, 0600, and reads the image size", () => {
    const png = fixture("evidence-1.png");
    const a = blobs.putBytes(png, "a.png");
    const b = blobs.putBytes(png, "other-name.png");
    expect(b.sha256).toBe(a.sha256);
    expect(a).toMatchObject({ mime: "image/png", bytes: png.length, width: 16, height: 12 });
    expect(blobs.pathOf(a.sha256)).toBe(join(dir, "data", "inbox-blobs", a.sha256.slice(0, 2), a.sha256));
    expect(statSync(blobs.pathOf(a.sha256)).mode & 0o777).toBe(0o600);
    expect(blobs.has(a.sha256)).toBe(true);
    expect(blobs.has("0".repeat(64))).toBe(false);
  });

  it("reads in chunks whose base64 JSON state frame fits under 1 MiB and flags the end", () => {
    const big = Buffer.alloc(1024 * 1024 + 10, 7);
    const { sha256 } = blobs.putBytes(big, "big.bin");
    const chunks: Buffer[] = [];
    let offset = 0;
    while (true) {
      const c = blobs.readChunk(sha256, offset);
      const frame = JSON.stringify({
        type: "state",
        entity: "blob",
        id: `${sha256}|${offset}`,
        value: { sha256, mime: "application/octet-stream", bytes: c.bytes, offset, data: c.data.toString("base64"), eof: c.eof },
      });
      expect(Buffer.byteLength(frame, "utf8")).toBeLessThan(1024 * 1024);
      chunks.push(c.data);
      offset += c.data.length;
      if (c.eof) break;
    }
    expect(Buffer.concat(chunks)).toEqual(big);
  });
});

describe("imageSize and mimeOf", () => {
  it("reads PNG and GIF headers, and finds a JPEG frame", () => {
    expect(imageSize(fixture("evidence-2.png"))).toEqual({ width: 12, height: 16 });
    const gif = Buffer.from("R0lGODlhCgAFAAAAACwAAAAACgAFAAAC", "base64");
    expect(imageSize(gif)).toEqual({ width: 10, height: 5 });
    // SOI, APP0 (len 4), SOF0 for 7x3.
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x07, 0x01, 0x01, 0x11, 0x00]);
    expect(imageSize(jpg)).toEqual({ width: 7, height: 3 });
    expect(imageSize(Buffer.from("not an image"))).toBeUndefined();
  });

  it("maps extensions", () => {
    expect(mimeOf("a.PNG")).toBe("image/png");
    expect(mimeOf("log.txt")).toBe("text/plain");
    expect(mimeOf("x.unknown")).toBe("application/octet-stream");
  });
});

describe("resolveAttachment", () => {
  it("allows files inside a root, relative paths from the first root", () => {
    const ws = join(dir, "ws");
    const out = join(dir, "out");
    mkdirSync(ws);
    mkdirSync(out);
    writeFileSync(join(ws, "a.png"), "x");
    writeFileSync(join(out, "b.png"), "y");
    expect(resolveAttachment(join(ws, "a.png"), [ws, out])).toBe(join(ws, "a.png").replace(/^\/var\//, "/private/var/"));
    expect(resolveAttachment(join(out, "b.png"), [ws, out])).toContain("b.png");
    expect(resolveAttachment("a.png", [ws, out])).toContain("a.png");
  });

  it("refuses paths outside, `..` escapes, symlink escapes, directories and missing files", () => {
    const ws = join(dir, "ws");
    mkdirSync(ws);
    writeFileSync(join(dir, "secret.txt"), "s");
    symlinkSync(join(dir, "secret.txt"), join(ws, "link.txt"));
    const outside = "attachment_outside_workspace";
    expect(() => resolveAttachment(join(dir, "secret.txt"), [ws])).toThrow(outside);
    expect(() => resolveAttachment(join(ws, "..", "secret.txt"), [ws])).toThrow(outside);
    expect(() => resolveAttachment(join(ws, "link.txt"), [ws])).toThrow(outside);
    expect(() => resolveAttachment(ws, [ws])).toThrow(outside);
    expect(() => resolveAttachment(join(ws, "nope.png"), [ws])).toThrow(outside);
    expect(() => resolveAttachment("/etc/hosts", [ws])).toThrow(outside);
  });

  it("refuses files over 20 MB", () => {
    const ws = join(dir, "ws");
    mkdirSync(ws);
    writeFileSync(join(ws, "big.bin"), Buffer.alloc(20 * 1024 * 1024 + 1));
    expect(() => resolveAttachment(join(ws, "big.bin"), [ws])).toThrow("attachment_too_large");
  });

  it("put reads the checked file itself: a swap to a symlink, a directory or a big file after the check fails", () => {
    const ws = join(dir, "ws");
    mkdirSync(ws);
    writeFileSync(join(dir, "secret.txt"), "outside");
    const file = join(ws, "a.txt");
    writeFileSync(file, "inside");
    const checked = resolveAttachment(file, [ws]);
    rmSync(file);
    symlinkSync(join(dir, "secret.txt"), file);
    expect(() => blobs.put(checked)).toThrow("attachment_outside_workspace");
    rmSync(file);
    mkdirSync(file);
    expect(() => blobs.put(checked)).toThrow("attachment_outside_workspace");
    rmSync(file, { recursive: true });
    writeFileSync(file, Buffer.alloc(20 * 1024 * 1024 + 1));
    expect(() => blobs.put(checked)).toThrow("attachment_too_large");
  });
});

describe("rewriteImages", () => {
  it("rewrites attached paths, keeps others, and handles <angle> paths and relative ones", () => {
    const m = new Map([["/w/a.png", "aaa"], ["/w/b c.png", "bbb"]]);
    const r = rewriteImages("![x](/w/a.png) ![y](</w/b c.png>) ![z](https://e.com/z.png) ![r](a.png)", m, "/w");
    expect(r.body).toBe("![x](oasis-blob:aaa) ![y](oasis-blob:bbb) ![z](https://e.com/z.png) ![r](oasis-blob:aaa)");
    expect([...r.used].sort()).toEqual(["aaa", "bbb"]);
  });
});

describe("BlobStore info & pruneUnreferenced", () => {
  it("info rejects bad names", () => {
    const info = blobs.putBytes(Buffer.from("hi"), "ok.txt");
    expect(blobs.info(info.sha256, "ok.txt").name).toBe("ok.txt");
    for (const bad of ["..", ".", "a/b", "a\\b", ""]) {
      expect(() => blobs.info(info.sha256, bad)).toThrow("invalid_attachment_name");
    }
  });

  it("pruneUnreferenced deletes unreferenced blobs older than 24h and keeps referenced or recent ones", () => {
    const oldUnref = blobs.putBytes(Buffer.from("old-unref"), "a.txt");
    const freshUnref = blobs.putBytes(Buffer.from("fresh-unref"), "b.txt");
    const oldRef = blobs.putBytes(Buffer.from("old-ref"), "c.txt");
    const now = Date.now();
    const oldTime = new Date(now - 25 * 60 * 60 * 1000);
    const { utimesSync } = require("node:fs") as typeof import("node:fs");
    utimesSync(blobs.pathOf(oldUnref.sha256), oldTime, oldTime);
    utimesSync(blobs.pathOf(oldRef.sha256), oldTime, oldTime);

    const removed = blobs.pruneUnreferenced(new Set([oldRef.sha256]), 24 * 60 * 60 * 1000, now);
    expect(removed).toBe(1);
    expect(blobs.has(oldUnref.sha256)).toBe(false);
    expect(blobs.has(freshUnref.sha256)).toBe(true);
    expect(blobs.has(oldRef.sha256)).toBe(true);
  });

  it("putBytes refreshes mtime when the blob already exists", () => {
    const data = Buffer.from("re-upload me");
    const first = blobs.putBytes(data, "a.txt");
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const { utimesSync } = require("node:fs") as typeof import("node:fs");
    utimesSync(blobs.pathOf(first.sha256), oldTime, oldTime);

    blobs.putBytes(data, "a.txt");
    const removed = blobs.pruneUnreferenced(new Set(), 24 * 60 * 60 * 1000, Date.now());
    expect(removed).toBe(0);
    expect(blobs.has(first.sha256)).toBe(true);
  });
});
