// The lead's model and stream function per provider id (a workspace's `agent_provider`) and model id (`agent_model`).

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Api, CredentialStore, Model, MutableModels } from "@earendil-works/pi-ai";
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
export function piAiProviders(credentials?: CredentialStore): ProviderResolver {
  let models: MutableModels | undefined;
  return (id, modelId) => {
    const all = (models ??= piAiCatalog(credentials));
    const list = all.getModels(id);
    const want = modelId ?? DEFAULT_MODELS[id];
    const model = (want ? list.find((m) => m.id === want) : undefined) ?? (modelId ? undefined : list[0]);
    if (!model) throw new Error(modelId ? `no model ${modelId} for provider: ${id}` : `no model for provider: ${id}`);
    return { model, streamFn: (m, c, o) => all.streamSimple(m, c, o) };
  };
}
