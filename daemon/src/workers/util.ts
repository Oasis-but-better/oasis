// Small helpers shared by the vendor mappers.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolKind } from "../contract/index.ts";
import { redact } from "../store/index.ts";

export const OUTPUT_LIMIT = 4000;

export function truncate(text: string, max = OUTPUT_LIMIT): string {
  return text.length <= max ? text : text.slice(0, max) + `\n[truncated ${text.length - max} chars]`;
}

export function firstLine(text: string, max = 140): string {
  const line = text.split("\n").find((l) => l.trim().length > 0) ?? "";
  return line.length <= max ? line : line.slice(0, max - 1) + "…";
}

/** Hands out text blobs. The store's `putBlob`, or nothing in unit tests. */
export type BlobWriter = (kind: string, data: string) => string;

/** Truncated output for a tool result; the full text goes to a blob when it is long. */
export function packOutput(text: string, putBlob?: BlobWriter): { output?: string; spill?: string } {
  if (!text) return {};
  if (text.length <= OUTPUT_LIMIT) return { output: text };
  return { output: truncate(text), ...(putBlob ? { spill: putBlob("worker-output", text) } : {}) };
}

/** Appends vendor lines to a file, secrets scrubbed. One file per task and session. */
export class RawLog {
  constructor(readonly path: string, private readonly secrets: () => readonly string[] = () => []) {
    mkdirSync(dirname(path), { recursive: true });
  }

  line(text: string): void {
    appendFileSync(this.path, redact(text, this.secrets()) + "\n");
  }
}

const KIND_BY_TOOL: Record<string, ToolKind> = {
  read: "read", view: "read", notebookread: "read", read_file: "read", view_file: "read", list_dir: "read",
  edit: "edit", write: "edit", multiedit: "edit", notebookedit: "edit", write_file: "edit",
  replace_file_content: "edit", file_change: "edit",
  bash: "bash", run_command: "bash", command_execution: "bash", shell: "bash",
  grep: "search", glob: "search", ls: "search", grep_search: "search", find_by_name: "search", search: "search",
  webfetch: "web", websearch: "web", web_search: "web", read_url_content: "web", search_web: "web",
};

export function toolKind(vendorTool: string): ToolKind {
  return KIND_BY_TOOL[vendorTool.toLowerCase()] ?? "other";
}

/** Text a sandbox or command policy leaves behind when it refuses a command. */
export const BLOCKED_TEXT =
  /operation not permitted|sandbox|permission denied|read-only file system|is not permitted|are not permitted|not allowed|blocked by|requires approval|command policy|refused/i;

/** An expired login, a bad key. */
export const AUTH_TEXT =
  /not logged in|please run \/login|\/login|invalid api key|invalid x-api-key|oauth token (has )?(expired|revoked)|authentication[_ ](failed|error)|401 unauthorized|please sign in|sign in again|log ?in again|session expired|unauthenticated|api key is missing|api key (is )?not configured/i;

/** A plan or rate limit. */
export const LIMIT_TEXT = /usage limit|rate[ _-]?limit|limit reached|quota (exceeded|exhausted)|too many requests|\b429\b|resource_exhausted/i;
