// Chat attachments: how an uploaded file reaches the lead (daemon/agent-loop.md, "Attachments").
// Uploads land in `<dataDir>/attachments/<id>` with `<id>.json` beside them (server.ts). The log line holds only the
// ids. `chat.send` checks the limits and saves a copy of every file the lead cannot read inline under the workspace
// folder, so the lead can hand its path to a worker. The request builder reloads everything from those two places.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { commonGitDir } from "../workers/claude.ts";

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENTS = 10;
export const MAX_INLINE_TEXT_BYTES = 100 * 1024;
/** Folder under the workspace folder that holds the saved copies. */
export const SAVE_DIR = ".oasis";
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

export interface AttachmentMeta {
  id: string;
  name: string;
  type: string;
  bytes: number;
}

export type AttachmentKind = "image" | "text" | "file";

/** One attachment as the request builder sees it. */
export interface AttachmentInput {
  meta: AttachmentMeta;
  kind: AttachmentKind;
  /** Image bytes (kind `image`) or the UTF-8 text (kind `text`). */
  data?: Uint8Array;
  text?: string;
  /** Absolute path of the saved copy (kinds `image` and `file`). */
  path?: string;
}

export const attachmentsDir = (dataDir: string): string => join(dataDir, "attachments");

export function readMeta(dir: string, id: string): AttachmentMeta | undefined {
  try {
    const m = JSON.parse(readFileSync(join(dir, `${id}.json`), "utf8")) as Partial<AttachmentMeta>;
    if (typeof m.name !== "string" || typeof m.type !== "string" || typeof m.bytes !== "number") return undefined;
    return { id, name: m.name, type: m.type, bytes: m.bytes };
  } catch {
    return undefined;
  }
}

/** A name that is safe as a file name: no folders, no leading dot, plain characters, at most 80 long. */
export function safeName(name: string): string {
  const base = basename(name.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "");
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 && base.length - dot <= 10 ? base.slice(dot) : "";
  const cut = base.length > 80 ? base.slice(0, 80 - ext.length) + ext : base;
  return cut === "" ? "file" : cut;
}

export const savedPath = (folder: string, meta: AttachmentMeta): string => join(folder, SAVE_DIR, "attachments", `${meta.id}-${safeName(meta.name)}`);

/** UTF-8 text without control characters other than tab, newline and carriage return. */
function utf8(data: Uint8Array): string | undefined {
  try {
    const s = new TextDecoder("utf-8", { fatal: true }).decode(data);
    return /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(s) ? undefined : s;
  } catch {
    return undefined;
  }
}

/** Image, text (UTF-8, at most 100 KB: inlined) or other file (saved to disk, path given). */
export function classify(meta: AttachmentMeta, data: Uint8Array): { kind: AttachmentKind; text?: string } {
  if (IMAGE_TYPES.has(meta.type.toLowerCase())) return { kind: "image" };
  if (data.length <= MAX_INLINE_TEXT_BYTES) {
    const text = utf8(data);
    if (text !== undefined) return { kind: "text", text };
  }
  return { kind: "file" };
}

/**
 * Keeps `.oasis/` out of git: a `.gitignore` of `*` inside it, plus the repo's `info/exclude` when the folder is a repo
 * (a workspace folder that holds repos one level down is not one itself, and `.oasis/` then sits outside every repo).
 */
export function excludeSaveDir(folder: string): void {
  const dir = join(folder, SAVE_DIR);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, ".gitignore"))) writeFileSync(join(dir, ".gitignore"), "*\n");
  const gitDir = commonGitDir(folder);
  if (!gitDir) return;
  const file = join(gitDir, "info", "exclude");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (text.split("\n").some((l) => l.trim().replace(/\/$/, "") === SAVE_DIR)) return;
  mkdirSync(join(gitDir, "info"), { recursive: true });
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${SAVE_DIR}/\n`);
}

/** Writes the saved copy when it is not there yet. Returns its absolute path. */
export function saveCopy(folder: string, meta: AttachmentMeta, data: Uint8Array): string {
  const path = savedPath(folder, meta);
  if (existsSync(path) && statSync(path).size === data.length) return path;
  excludeSaveDir(folder);
  mkdirSync(join(folder, SAVE_DIR, "attachments"), { recursive: true });
  const tmp = `${path}.part`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
  return path;
}

/** Loads one attachment for a request. Saves the copy a worker will need; undefined when the upload is gone. */
export function loadAttachment(dir: string, folder: string | undefined, id: string): AttachmentInput | undefined {
  const meta = readMeta(dir, id);
  if (!meta) return undefined;
  let data: Buffer;
  try {
    data = readFileSync(join(dir, id));
  } catch {
    return undefined;
  }
  const c = classify(meta, data);
  if (c.kind === "text") return { meta, kind: "text", text: c.text! };
  let path: string | undefined;
  if (folder) {
    try {
      path = saveCopy(folder, meta, data);
    } catch {
      path = undefined;
    }
  }
  return { meta, kind: c.kind, ...(c.kind === "image" ? { data } : {}), ...(path ? { path } : {}) };
}

/**
 * The text of an attachment for the paste guard: text/*, JSON, or any file that decodes as UTF-8 (what the lead would
 * inline). Undefined for images and binary files.
 */
export function attachmentText(dir: string, id: string): string | undefined {
  const meta = readMeta(dir, id);
  if (!meta || IMAGE_TYPES.has(meta.type.toLowerCase())) return undefined;
  let data: Buffer;
  try {
    data = readFileSync(join(dir, id));
  } catch {
    return undefined;
  }
  const type = meta.type.toLowerCase();
  if (type.startsWith("text/") || type === "application/json" || type.endsWith("+json")) return data.toString("utf8");
  return utf8(data);
}

/** Delete an uploaded attachment and its metadata (a refused upload's plaintext does not stay on disk). */
export function removeAttachment(dir: string, id: string): void {
  for (const f of [id, `${id}.json`]) rmSync(join(dir, f), { force: true });
}

/** `chat.send` check: at most 10, each uploaded and at most 20 MB. Throws a message the app shows. */
export function checkAttachments(dir: string, ids: string[]): void {
  if (ids.length > MAX_ATTACHMENTS) throw new Error(`too many attachments (max ${MAX_ATTACHMENTS} per message)`);
  for (const id of ids) {
    const meta = readMeta(dir, id);
    if (!meta) throw new Error(`attachment not uploaded: ${id}`);
    if (meta.bytes > MAX_ATTACHMENT_BYTES) throw new Error(`attachment too large (max 20 MB): ${meta.name}`);
  }
}

/** Saves the copies for a message (images and other files; text is inlined). Called when the message is sent. */
export function saveForMessage(dir: string, folder: string, ids: string[]): void {
  for (const id of ids) loadAttachment(dir, folder, id);
}

const kb = (n: number): string => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  return "`".repeat(longest + 1);
}

/**
 * The user message as the model reads it. Text files are inlined, images go in as image blocks when the model takes
 * images (else the path is all it gets), other files as a path with size and type.
 */
export function renderUserMessage(
  text: string,
  ids: readonly string[],
  load: (id: string) => AttachmentInput | undefined,
  vision: boolean,
): string | (TextContent | ImageContent)[] {
  if (ids.length === 0) return text;
  const notes: string[] = [];
  const images: ImageContent[] = [];
  for (const id of ids) {
    const a = load(id);
    if (!a) {
      notes.push(`[Attachment ${id} is no longer available.]`);
      continue;
    }
    const m = a.meta;
    const where = a.path ? `saved at ${a.path}` : "not saved on disk";
    if (a.kind === "text") {
      const f = fence(a.text!);
      notes.push(`[Attached file: ${m.name}]\n${f}\n${a.text}\n${f}`);
    } else if (a.kind === "image" && vision && a.data) {
      images.push({ type: "image", data: Buffer.from(a.data).toString("base64"), mimeType: m.type });
      notes.push(`[Attached image ${images.length}: ${m.name} (${m.type}, ${kb(m.bytes)}), ${where}]`);
    } else {
      notes.push(`[Attached ${a.kind === "image" ? "image" : "file"}: ${m.name} (${m.type || "unknown type"}, ${kb(m.bytes)}), ${where}]`);
    }
  }
  const body = [text, ...notes].filter((s) => s !== "").join("\n\n");
  return images.length ? [{ type: "text", text: body }, ...images] : body;
}
