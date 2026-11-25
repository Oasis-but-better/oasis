// The lead's model and stream function per provider id (a workspace's `agent_provider`) and model id (`agent_model`).

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, CredentialStore, Model, MutableModels } from "@earendil-works/pi-ai";
import type { PlanLimit } from "../contract/index.ts";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";

export interface LeadProvider {
  model: Model<Api>;
  streamFn: StreamFn;
}

/** `modelId` absent = the provider's default model. */
export type ProviderResolver = (providerId: string, modelId?: string) => LeadProvider;

/** The default lead model per provider id: DeepSeek V4.1 Flash. Others fall back to the first chat model. */
export const DEFAULT_MODELS: Record<string, string> = { deepseek: "deepseek-flash" };

/** The built-in catalog with credentials from the Keychain (API keys and OAuth sign-ins, refreshed by pi-ai). */
export function piAiCatalog(credentials?: CredentialStore): MutableModels {
  return builtinModels(credentials ? { credentials } : {});
}

/** pi-ai's built-in catalog. A raw key may arrive per request through `getApiKey`; otherwise pi-ai resolves the stored credential. */
export function piAiProviders(credentials?: CredentialStore, onLimits?: (l: PlanLimit) => void): ProviderResolver {
  let models: MutableModels | undefined;
  return (id, modelId) => {
    const all = (models ??= piAiCatalog(credentials));
    const list = all.getModels(id);
    const want = modelId ?? DEFAULT_MODELS[id];
    const model = (want ? list.find((m) => m.id === want) : undefined) ?? (modelId ? undefined : list[0]);
    if (!model) throw new Error(modelId ? `no model ${modelId} for provider: ${id}` : `no model for provider: ${id}`);
    if (id !== "anthropic" || !onLimits) return { model, streamFn: (m, c, o) => all.streamSimple(m, c, o) };
    // A Claude plan answers every request with its plan windows: keep them current even when no Claude Code worker runs.
    return {
      model,
      streamFn: (m, c, o) => all.streamSimple(m, c, {
        ...o,
        onResponse: async (res, mm) => {
          const l = claudeLimitsFromHeaders(res.headers);
          if (l) onLimits(l);
          await o?.onResponse?.(res, mm);
        },
      }),
    };
  };
}

/** The Claude plan's 5-hour and weekly windows from Anthropic's `anthropic-ratelimit-unified-*` response headers.
 *  The same account backs Claude Code workers, so it is stored as the `claude-code` limit. Null when absent (API keys). */
export function claudeLimitsFromHeaders(headers: Record<string, string>, now: Date = new Date()): PlanLimit | null {
  const h = (k: string) => headers[k] ?? headers[k.toLowerCase()];
  const windows: PlanLimit["windows"] = [];
  for (const [key, label] of [["5h", "5h"], ["7d", "weekly"]] as const) {
    const used = Number(h(`anthropic-ratelimit-unified-${key}-utilization`));
    const reset = Number(h(`anthropic-ratelimit-unified-${key}-reset`));
    if (!Number.isFinite(used) || h(`anthropic-ratelimit-unified-${key}-utilization`) === undefined) continue;
    windows.push({ window: label, used, resets_at: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : now.toISOString() });
  }
  return windows.length ? { provider: "claude-code", windows, read_at: now.toISOString() } : null;
}
