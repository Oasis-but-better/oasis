// Shared scalar types. Source: docs/protocol.md.

export type WorkerProvider = "claude-code" | "codex" | "antigravity" | "kimi";

export const WORKER_PROVIDERS = ["claude-code", "codex", "antigravity", "kimi"] as const satisfies readonly WorkerProvider[];

/** CLI providers verified in the setup & usage hub. */
export const ACTIVE_PROVIDERS: readonly WorkerProvider[] = ["claude-code", "antigravity", "codex"];

export const isActiveProvider = (p: string): p is WorkerProvider => (ACTIVE_PROVIDERS as readonly string[]).includes(p);

export type MergeMethod = "squash" | "merge" | "rebase";

/** `while_working` is from before Oasis stopped running agents: nothing counted as work, so it never held. It now reads as `always`. */
export type KeepAwakeMode = "off" | "while_working" | "always" | "timed";
