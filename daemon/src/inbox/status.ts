// Pure helpers for threads: titles, previews and the labels the agents show under.

import type { InboxAgent } from "../contract/index.ts";

export const TITLE_MAX = 80;
export const PREVIEW_MAX = 140;

export const AGENT_LABEL: Record<InboxAgent, string> = { "claude-code": "Claude", antigravity: "Antigravity" };

/** First non-empty line of the message, at most 80 characters. */
export function titleOf(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  return line.length > TITLE_MAX ? `${line.slice(0, TITLE_MAX - 1).trimEnd()}…` : line || "Untitled";
}

/** Plain text of a Markdown body: no images, link targets, fences, heading marks or emphasis; one line, 140 characters. */
export function previewOf(markdown: string): string {
  const text = markdown
    .replace(/```[a-z0-9_-]*\n?/gi, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+(\[[ xX]\]\s+)?/gm, "")
    .replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, " ")
    .replace(/\|/g, " ")
    .replace(/[*_~`]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX - 1).trimEnd()}…` : text;
}

/** Sum of run durations in milliseconds. The app words it ("Worked 14 min"). */
export const sumMs = (xs: readonly number[]): number => xs.reduce((a, b) => a + Math.max(0, b), 0);
