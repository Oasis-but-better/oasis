import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_ATTACHMENT_BYTES, checkAttachments, loadAttachment, renderUserMessage, safeName, savedPath } from "./attachments.ts";
import { buildRequest } from "./request.ts";

let root: string;
let dir: string;
let folder: string;

function put(id: string, name: string, type: string, data: Buffer | string, bytes?: number): void {
  const b = Buffer.from(data);
  writeFileSync(join(dir, id), b);
  writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, name, type, bytes: bytes ?? b.length }));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "oasis-att-"));
  dir = join(root, "attachments");
  folder = join(root, "ws");
  mkdirSync(dir);
  mkdirSync(folder);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("attachments reach the lead", () => {
  it("inlines a small UTF-8 file as a fenced block with its name", () => {
    put("t1", "notes.md", "text/markdown", "hello ```code``` there");
    const m = renderUserMessage("see this", ["t1"], (id) => loadAttachment(dir, folder, id), true);
    expect(typeof m).toBe("string");
    expect(m).toContain("[Attached file: notes.md]");
    expect(m).toContain("````\nhello ```code``` there\n````");
    expect(existsSync(join(folder, ".oasis"))).toBe(false); // inlined text is not saved
  });

  it("sends an image as an image block when the model takes images, and saves a copy", () => {
    const png = Buffer.from([1, 2, 3, 4]);
    put("i1", "shot.jpg", "image/jpeg", png);
    const m = renderUserMessage("look", ["i1"], (id) => loadAttachment(dir, folder, id), true);
    expect(Array.isArray(m)).toBe(true);
    const parts = m as { type: string; text?: string; data?: string; mimeType?: string }[];
    expect(parts[1]).toEqual({ type: "image", data: png.toString("base64"), mimeType: "image/jpeg" });
    const path = savedPath(folder, { id: "i1", name: "shot.jpg", type: "image/jpeg", bytes: 4 });
    expect(parts[0]!.text).toContain(path);
    expect(readFileSync(path)).toEqual(png);
    expect(readFileSync(join(folder, ".oasis", ".gitignore"), "utf8")).toBe("*\n");
  });

  it("an image for a model without image input is a path only", () => {
    put("i2", "a.png", "image/png", Buffer.from([9, 9]));
    const m = renderUserMessage("", ["i2"], (id) => loadAttachment(dir, folder, id), false);
    expect(typeof m).toBe("string");
    expect(m).toContain(join(folder, ".oasis", "attachments", "i2-a.png"));
  });

  it("a binary or large file is a path with size and type", () => {
    put("b1", "data.bin", "application/octet-stream", Buffer.from([0, 1, 2, 0]));
    put("b2", "big.txt", "text/plain", "x".repeat(101 * 1024));
    const m = renderUserMessage("x", ["b1", "b2"], (id) => loadAttachment(dir, folder, id), true) as string;
    expect(m).toContain("[Attached file: data.bin (application/octet-stream, 4 B), saved at ");
    expect(m).toContain("big.txt (text/plain, 101 KB)");
    expect(existsSync(join(folder, ".oasis", "attachments", "b2-big.txt"))).toBe(true);
  });

  it("excludes .oasis/ through info/exclude when the folder is a repo", () => {
    execFileSync("git", ["init", "-q"], { cwd: folder });
    put("b1", "d.bin", "application/octet-stream", Buffer.from([0, 1]));
    loadAttachment(dir, folder, "b1");
    expect(readFileSync(join(folder, ".git", "info", "exclude"), "utf8")).toContain(".oasis/");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: folder, encoding: "utf8" })).toBe("");
  });

  it("a missing upload becomes a note, not a crash", () => {
    const m = renderUserMessage("hi", ["gone"], (id) => loadAttachment(dir, folder, id), true);
    expect(m).toContain("no longer available");
  });

  it("refuses more than 10, an unknown id and a file over 20 MB", () => {
    put("big", "huge.bin", "application/octet-stream", "x", MAX_ATTACHMENT_BYTES + 1);
    expect(() => checkAttachments(dir, Array.from({ length: 11 }, (_, i) => `a${i}`))).toThrow("too many attachments");
    expect(() => checkAttachments(dir, ["nope"])).toThrow("attachment not uploaded: nope");
    expect(() => checkAttachments(dir, ["big"])).toThrow("attachment too large (max 20 MB)");
  });

  it("safeName strips folders and odd characters", () => {
    expect(safeName("../../etc/pass wd.txt")).toBe("pass_wd.txt");
    expect(safeName("...")).toBe("file");
    expect(safeName(`${"a".repeat(200)}.png`).length).toBeLessThanOrEqual(80);
  });

  it("buildRequest rebuilds a user_message with attachments from ids alone", () => {
    put("t1", "log.txt", "text/plain", "boom");
    put("i1", "s.jpg", "image/jpeg", Buffer.from([5, 6]));
    const events = [{ seq: 1, ts: "2026-01-01T00:00:00.000Z", session: "agent:w", type: "user_message", source: "ios", text: "why", attachments: ["t1", "i1"] }];
    const base = {
      system: "s", tools: [], model: { api: "openai-completions" as const, provider: "x", id: "m" }, wire: (n: string) => n,
      getBlob: () => undefined, limits: { maxToolCalls: 1, maxTurnMs: 1 }, context: null,
      attachment: (id: string) => loadAttachment(dir, folder, id),
    };
    const withVision = buildRequest(events as never, { ...base, vision: true }).messages.at(-1)!;
    const noVision = buildRequest(events as never, { ...base, vision: false }).messages.at(-1)!;
    const parts = (withVision as { content: { type: string }[] }).content;
    expect(parts.map((p) => p.type)).toEqual(["text", "image"]);
    expect(typeof (noVision as { content: unknown }).content).toBe("string");
    expect((noVision as { content: string }).content).toContain("boom");
  });
});
