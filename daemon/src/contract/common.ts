// Shared scalar types. Source: docs/protocol.md.

export type WorkerProvider = "claude-code" | "codex" | "antigravity" | "kimi";

export const WORKER_PROVIDERS = ["claude-code", "codex", "antigravity", "kimi"] as const satisfies readonly WorkerProvider[];

/** CLI providers verified in the setup & usage hub. */
export const ACTIVE_PROVIDERS: readonly WorkerProvider[] = ["claude-code", "antigravity", "codex"];

export const isActiveProvider = (p: string): p is WorkerProvider => (ACTIVE_PROVIDERS as readonly string[]).includes(p);

/** Terminal bounds the guards and the daemon enforce. */
export const TERMINAL_LIMITS = {
  sessions: 4,
  inputBytes: 64 * 1024,
  minCols: 2,
  maxCols: 500,
  minRows: 1,
  maxRows: 300,
} as const;

export type MergeMethod = "squash" | "merge" | "rebase";

/** `while_working` is from before Oasis stopped running agents: nothing counted as work, so it never held. It now reads as `always`. */
export type KeepAwakeMode = "off" | "while_working" | "always" | "timed";
