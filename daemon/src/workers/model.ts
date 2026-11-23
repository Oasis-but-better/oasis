// The worker model choice: one string per CLI, passed as that CLI's own model flag. Absent = no flag.

import type { WorkerProvider } from "../contract/index.ts";

/** A model id is passed as a flag value, so it must be one plain token: no spaces, never a flag itself. */
export function validModel(model: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,119}$/.test(model);
}

/** Throws on a bad id; returns it trimmed, or undefined for empty. */
export function checkModel(model: string | undefined): string | undefined {
  const m = model?.trim();
  if (!m) return undefined;
  if (!validModel(m)) throw new Error(`bad model id: ${m}`);
  return m;
}

/** The CLI flags for a model. Antigravity gets none: over ACP it is a `session/set_model` call after `session/new`. */
export function modelArgs(provider: WorkerProvider, model: string | undefined): string[] {
  if (!model) return [];
  if (provider === "claude-code") return ["--model", model];
  if (provider === "codex") return ["-m", model];
  return [];
}
