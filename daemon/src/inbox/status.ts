// Pure helpers for threads: titles, previews and the labels the agents show under.

import type { InboxAgent } from "../contract/index.ts";

export const TITLE_MAX = 200;
export const PREVIEW_MAX = 140;

export const AGENT_LABEL: Record<InboxAgent, string> = { "claude-code": "Claude", antigravity: "Antigravity" };

/**
 * Shortens text to at most `max` characters without an ellipsis: it ends at the last sentence or block
 * break that keeps at least a third of the room, else at the last space.
 */
export function fitText(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  let cut = -1;
  for (const m of head.matchAll(/[.!?](?=\s)| · /g)) {
    const end = m[0] === " · " ? m.index : m.index + 1;
    if (end <= max) cut = end;
  }
  if (cut < max / 3) cut = head.lastIndexOf(" ", max);
  if (cut <= 0) cut = max;
  return text.slice(0, cut).trimEnd();
}

/** First non-empty line of the message, at most 200 characters. */
export function titleOf(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return fitText(line, TITLE_MAX) || "Untitled";
}

const BLOCK_MARK = /^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+(\[[ xX]\]\s+)?/;

/** Plain text of one Markdown line: no images, link targets, block marks, table pipes or emphasis. */
function plainLine(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(BLOCK_MARK, "")
    .replace(/\|/g, " ")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Plain text of a Markdown body on one line, at most 140 characters, cut without an ellipsis. Paragraphs,
 * headings, list items and code blocks are joined with " · ", or a space after a sentence or a colon; lines
 * inside a paragraph with a space.
 */
export function previewOf(markdown: string): string {
  let out = "";
  let gap = false;
  let afterHeading = false;
  for (const raw of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw) || raw.trim() === "") { gap = true; continue; }
    if (/^\s*\|?[\s:|-]{3,}\|?\s*$/.test(raw)) continue;
    const text = plainLine(raw);
    if (!text) continue;
    const block = gap || afterHeading || BLOCK_MARK.test(raw);
    if (out) out += block && !/[.!?:]$/.test(out) ? " · " : " ";
    out += text;
    afterHeading = /^\s{0,3}#{1,6}\s/.test(raw);
    gap = false;
  }
  return fitText(out, PREVIEW_MAX);
}

/**
 * What a thread row shows: the lead of the last message. Tables, code fences and image lines are left out;
 * once text has started, the first of them ends the lead. A message of only those falls back to `previewOf`.
 */
export function leadPreviewOf(markdown: string): string {
  const kept: string[] = [];
  let fenced = false;
  for (const line of markdown.split("\n")) {
    const skip = fenced || /^\s*(```|~~~)/.test(line) || /^\s*\|/.test(line) || /^\s*!\[[^\]]*\]\([^)]*\)\s*$/.test(line);
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (skip) {
      if (kept.some((l) => l.trim() !== "")) break;
      continue;
    }
    kept.push(line);
  }
  const lead = previewOf(kept.join("\n"));
  return lead || previewOf(markdown);
}

/** Sum of run durations in milliseconds. The app words it ("Worked 14 min"). */
export const sumMs = (xs: readonly number[]): number => xs.reduce((a, b) => a + Math.max(0, b), 0);
