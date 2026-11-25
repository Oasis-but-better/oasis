// The PR description a worker writes: `.oasis-pr/body.md` in its worktree, with screenshots and recordings beside it,
// embedded as `![alt](./name.png)`. Oasis opens or edits the PR with `gh --body-file --attach`, which uploads each
// referenced file and rewrites the reference to the uploaded URL. The folder is in the repo's info/exclude, so it is
// never committed. `.sent` holds the hash of what was last sent, so a push without a new description leaves the PR body
// (and any edit the user made on GitHub) alone.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, normalize } from "node:path";
import type { EvidenceEvent } from "../contract/index.ts";
import { commonGitDir } from "./claude.ts";

export const PR_DIR = ".oasis-pr";
const BODY = "body.md";
const COMPOSED = ".pr-body.md";
const SENT = ".sent";
const MEDIA = /\.(png|jpe?g|gif|webp|svg|mp4|mov|webm)$/i;
const MAX_ATTACH = 50;

/**
 * Adds `.oasis-pr/` and `.worktrees/` to the repo's `info/exclude` (shared by every worktree of the repo). `.worktrees/`
 * matters when the workspace folder is the repo itself (a folder workspace). Safe to call again.
 */
export function excludePrDir(worktree: string): void {
  const gitDir = commonGitDir(worktree);
  if (!gitDir) return;
  const info = join(gitDir, "info");
  const file = join(info, "exclude");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const have = new Set(text.split("\n").map((l) => l.trim().replace(/\/$/, "")));
  const add = [PR_DIR, ".worktrees"].filter((p) => !have.has(p));
  if (add.length === 0) return;
  mkdirSync(info, { recursive: true });
  appendFileSync(file, `${text === "" || text.endsWith("\n") ? "" : "\n"}${add.map((p) => `${p}/\n`).join("")}`);
}

/** Local files the body embeds: `![alt](./x.png)` or `src="./x.png"`, inside `.oasis-pr/`, existing, media only. */
export function referencedMedia(body: string, dir: string): string[] {
  const refs = [
    ...[...body.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1] as string),
    ...[...body.matchAll(/\bsrc\s*=\s*["']([^"']+)["']/g)].map((m) => m[1] as string),
  ];
  const out: string[] = [];
  for (const r of refs) {
    if (/^[a-z]+:/i.test(r) || r.startsWith("/")) continue;
    const rel = normalize(r).replace(/^\.\//, "");
    if (rel.startsWith("..") || !MEDIA.test(rel) || !existsSync(join(dir, rel))) continue;
    if (!out.includes(rel)) out.push(rel);
  }
  return out.slice(0, MAX_ATTACH);
}

export interface PrContent {
  /** The worker's Markdown, without the Oasis footer. */
  body: string;
  /** Directory gh runs in, so body references and `--attach` paths resolve the same way. */
  dir: string;
  /** File name of the composed body inside `dir`. */
  bodyFile: string;
  /** `./name.png` paths relative to `dir`. */
  attach: string[];
  hash: string;
}

/** The worker's description with the Oasis footer, or undefined when it wrote none. */
export function readPrContent(worktree: string, task: number): PrContent | undefined {
  const dir = join(worktree, PR_DIR);
  const src = join(dir, BODY);
  if (!existsSync(src)) return undefined;
  const body = readFileSync(src, "utf8").trim();
  if (body === "") return undefined;
  const media = referencedMedia(body, dir);
  const h = createHash("sha256").update(body);
  for (const m of media) h.update(m).update(readFileSync(join(dir, m)));
  writeFileSync(join(dir, COMPOSED), `${body}\n\n---\nOpened by Oasis from task ${task}.\n`);
  return { body, dir, bodyFile: COMPOSED, attach: media.map((m) => `./${m}`), hash: h.digest("hex") };
}

/**
 * The worker's verdict per acceptance criterion: task-list items like "- [x] 3. …" under any heading, keyed by the
 * criterion's number. Items without a number are ignored, so an unrelated checklist cannot tick the wrong criterion.
 */
export function criteriaTicks(body: string): Map<number, boolean> {
  const out = new Map<number, boolean>();
  for (const m of body.matchAll(/^\s*[-*]\s+\[([ xX])\]\s+(\d+)[.)]\s/gm)) out.set(Number(m[2]), (m[1] as string) !== " ");
  return out;
}

/** Alt text per referenced file, for captions. */
function altText(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of body.matchAll(/!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?/g)) out.set(normalize(m[2] as string).replace(/^\.\//, ""), (m[1] as string).trim());
  return out;
}

/** A JPEG preview, at most 1200 px on the long side, made with macOS `sips`. Undefined when sips fails. */
function preview(file: string): Uint8Array | undefined {
  const dir = mkdtempSync(join(tmpdir(), "oasis-ev-"));
  const out = join(dir, "p.jpg");
  try {
    execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", "-s", "formatOptions", "70", "-Z", "1200", file, "--out", out], { stdio: "ignore", timeout: 20_000 });
    return readFileSync(out);
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * One `evidence` event per file the description embeds, so the app shows the same screenshots the PR has.
 * Screenshots carry a JPEG preview blob; recordings carry only their caption (the PR has the file).
 */
export function evidenceEvents(c: PrContent, putBlob: (kind: string, data: Uint8Array) => string): EvidenceEvent[] {
  const alt = altText(c.body);
  return c.attach.map((a) => {
    const rel = a.replace(/^\.\//, "");
    const name = basename(rel);
    const caption = alt.get(rel) || name;
    if (/\.(mp4|mov|webm)$/i.test(rel)) return { type: "evidence", kind: "recording", caption, name, batch: c.hash };
    const jpg = preview(join(c.dir, rel));
    return { type: "evidence", kind: "screenshot", caption, name, batch: c.hash, ...(jpg ? { file: putBlob("evidence", jpg) } : {}) };
  });
}

/** The content changed since it was last sent (or was never sent). */
export function prContentChanged(c: PrContent): boolean {
  const f = join(c.dir, SENT);
  return !existsSync(f) || readFileSync(f, "utf8").trim() !== c.hash;
}

export function markPrContentSent(c: PrContent): void {
  writeFileSync(join(c.dir, SENT), `${c.hash}\n`);
}
