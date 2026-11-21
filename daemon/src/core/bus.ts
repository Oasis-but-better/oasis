import type { Bus } from "./interfaces.ts";

/** Minimal typed in-process pub/sub. Handlers run synchronously in subscription order. */
export function createBus<M extends Record<string, unknown>>(): Bus<M> {
  const handlers = new Map<keyof M, Set<(p: never) => void>>();
  return {
    on(topic, handler) {
      let set = handlers.get(topic);
      if (!set) handlers.set(topic, (set = new Set()));
      set.add(handler as (p: never) => void);
      return () => void set.delete(handler as (p: never) => void);
    },
    emit(topic, payload) {
      for (const h of [...(handlers.get(topic) ?? [])]) (h as (p: typeof payload) => void)(payload);
    },
  };
}
