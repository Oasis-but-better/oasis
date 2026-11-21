// Shared helpers for the lead tools: input checks, result builders, workspace lookup.

import type { Repo, Workspace } from "../contract/index.ts";
import type { ToolContext, ToolResult } from "../core/index.ts";

export const MAX_OUTPUT = 100_000;

export function ok(preview: string, output?: string): ToolResult {
  return { ok: true, preview, ...(output !== undefined ? { output } : {}) };
}

export function fail(message: string): ToolResult {
  return { ok: false, preview: message, output: message };
}

export function clip(text: string, max = MAX_OUTPUT): string {
  return text.length > max ? `${text.slice(0, max)}\n[truncated: ${text.length - max} more chars]` : text;
}

export function firstLine(text: string, max = 120): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export class InputError extends Error {}

type Obj = Record<string, unknown>;

export function asObj(input: unknown): Obj {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new InputError("input must be an object");
  return input as Obj;
}

export function str(o: Obj, key: string, opts: { optional?: boolean; max?: number } = {}): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new InputError(`${key} is required`);
  }
  if (typeof v !== "string") throw new InputError(`${key} must be a string`);
  if (v.length > (opts.max ?? 20_000)) throw new InputError(`${key} is too long`);
  return v;
}

export function reqStr(o: Obj, key: string, max?: number): string {
  const v = str(o, key, { max });
  if (v === undefined || v.trim() === "") throw new InputError(`${key} must not be empty`);
  return v;
}

export function int(o: Obj, key: string, opts: { optional?: boolean; min?: number; max?: number } = {}): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new InputError(`${key} is required`);
  }
  if (typeof v !== "number" || !Number.isInteger(v)) throw new InputError(`${key} must be an integer`);
  if (v < (opts.min ?? 0)) throw new InputError(`${key} is too small`);
  if (opts.max !== undefined && v > opts.max) throw new InputError(`${key} is too large`);
  return v;
}

export function reqInt(o: Obj, key: string): number {
  return int(o, key) as number;
}

export function strList(o: Obj, key: string, opts: { optional?: boolean } = {}): string[] | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new InputError(`${key} is required`);
  }
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new InputError(`${key} must be a list of strings`);
  return v as string[];
}

/** Runs a tool body; an InputError becomes a failed result the model can read and fix. */
export async function guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof InputError) return fail(`invalid input: ${e.message}`);
    return fail(e instanceof Error ? e.message : String(e));
  }
}

export function workspaceOf(ctx: ToolContext): Workspace {
  const ws = ctx.store.get<Workspace>("workspaces", ctx.workspace);
  if (!ws) throw new InputError(`unknown workspace: ${ctx.workspace}`);
  return ws;
}

/** The repo named by `repo`, or the only one. */
export function pickRepo(ws: Workspace, name: string | undefined): Repo {
  if (name !== undefined) {
    const r = ws.repos.find((x) => x.id === name || x.id.split("/").pop() === name);
    if (!r) throw new InputError(`unknown repo: ${name} (workspace repos: ${ws.repos.map((x) => x.id).join(", ") || "none"})`);
    return r;
  }
  const [only] = ws.repos;
  if (!only) throw new InputError("workspace has no repos");
  if (ws.repos.length > 1) throw new InputError(`several repos, pass repo (${ws.repos.map((x) => x.id).join(", ")})`);
  return only;
}
