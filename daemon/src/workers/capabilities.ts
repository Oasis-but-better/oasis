// What Oasis can do with each worker CLI, sent in the snapshot as `worker_capabilities` (docs/protocol.md). The app
// shows a control only when its flag is true. Each runtime declares its own set; the daemon sends the set of the
// runtime a new task would run on (a setting or the installed CLI's version picks it). Change a flag here when a
// runtime gains or loses the feature.

import type { WorkerCapabilities, WorkerProvider } from "../contract/index.ts";

const NONE = { steer: false, interrupt: false, approvals: false, mcp: false } as const;

/** `claude -p` (fallback, `claude_runtime: "print"`): `--resume`, sandbox settings file, `--model`, `--autocompact`, `CLAUDE_CONFIG_DIR`. */
export const CLAUDE_PRINT_CAPS: WorkerCapabilities = {
  ...NONE, resume: true, sandbox: true, reasoning_effort: false, model_choice: true, context_limit: true, config_dir: true, runtime: "print",
};

/** Claude Agent SDK `query()` with streaming input: steer by a queued user message, `interrupt()`, `canUseTool`, `effort`, `mcpServers`. */
export const CLAUDE_SDK_CAPS: WorkerCapabilities = {
  resume: true, sandbox: true, reasoning_effort: true, model_choice: true, context_limit: true, config_dir: true,
  approvals: true, steer: true, interrupt: true, mcp: true, runtime: "sdk",
};

/** `codex exec --json` (fallback when the CLI has no usable app-server): `exec resume`, `--sandbox workspace-write`, `-m`, `CODEX_HOME`. */
export const CODEX_EXEC_CAPS: WorkerCapabilities = {
  ...NONE, resume: true, sandbox: true, reasoning_effort: false, model_choice: true, context_limit: true, config_dir: true, runtime: "exec",
};

/** `codex app-server` (JSON-RPC, CLI 0.147 and later): `thread/resume`, `turn/steer`, `turn/interrupt`, approval requests, `effort`, `mcp_servers` config. */
export const CODEX_APP_SERVER_CAPS: WorkerCapabilities = {
  resume: true, sandbox: true, reasoning_effort: true, model_choice: true, context_limit: true, config_dir: true,
  approvals: true, steer: true, interrupt: true, mcp: true, runtime: "app-server",
};

/**
 * An ACP agent (`session/prompt`, `session/cancel`, `session/request_permission`, `mcpServers` on `session/new`).
 * ACP has no mid-turn message: `steer` is false. Sandbox, models and config folder come from the agent's table entry.
 */
export function acpCaps(o: { sandbox: boolean; model_choice: boolean; config_dir: boolean }): WorkerCapabilities {
  return {
    resume: true, sandbox: o.sandbox, reasoning_effort: false, model_choice: o.model_choice, context_limit: false, config_dir: o.config_dir,
    approvals: true, steer: false, interrupt: true, mcp: true, runtime: "acp",
  };
}

/** For a CLI with no adapter on this daemon. */
export const NO_CAPS: WorkerCapabilities = {
  ...NONE, resume: false, sandbox: false, reasoning_effort: false, model_choice: false, context_limit: false, config_dir: false, runtime: "none",
};

/** CLIs whose config folder Oasis can point elsewhere (`worker_homes`): `CLAUDE_CONFIG_DIR`, `CODEX_HOME`. */
export const CONFIG_DIR_PROVIDERS: readonly WorkerProvider[] = ["claude-code", "codex"];

/** `worker_capabilities` for the snapshot, from the adapters' current runtimes. */
export function workerCapabilities(adapters: Partial<Record<WorkerProvider, { capabilities(): WorkerCapabilities }>>): Record<WorkerProvider, WorkerCapabilities> {
  const out = {} as Record<WorkerProvider, WorkerCapabilities>;
  for (const p of ["claude-code", "codex", "antigravity", "kimi", "gemini"] as const) out[p] = adapters[p]?.capabilities() ?? NO_CAPS;
  return out;
}
