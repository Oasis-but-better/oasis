// The lead's model and stream function per provider id (a workspace's `agent_provider`).

import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createModels, type Api, type Model, type MutableModels } from "@earendil-works/pi-ai";

export interface LeadProvider {
  model: Model<Api>;
  streamFn: StreamFn;
}

export type ProviderResolver = (providerId: string) => LeadProvider;

/** pi-ai's own catalog: the first chat model of the provider. Keys arrive per request through `getApiKey`. */
export function piAiProviders(): ProviderResolver {
  let models: MutableModels | undefined;
  return (id) => {
    const all = (models ??= createModels());
    const model = all.getModels(id)[0];
    if (!model) throw new Error(`no model for provider: ${id}`);
    return { model, streamFn: (m, c, o) => all.streamSimple(m, c, o) };
  };
}
