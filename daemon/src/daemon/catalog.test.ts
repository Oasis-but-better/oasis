import { describe, expect, it } from "vitest";
import { buildLeadCatalog } from "./catalog.ts";
import type { KeySource } from "./keys.ts";
import type { Registry } from "../tui/registry.ts";

const model = (id: string, contextWindow: number) => ({ id, contextWindow, maxTokens: 1, cost: { input: 0, output: 0, cacheRead: 0 } });
const reg: Registry = {
  getProviders: () => [
    { id: "anthropic", name: "Anthropic", auth: { apiKey: { name: "key", login: {} }, oauth: { name: "Claude", isSubscription: true } } },
    { id: "deepseek", name: "DeepSeek", auth: { apiKey: { name: "key", login: {} } } },
    { id: "openai-codex", name: "ChatGPT", auth: { oauth: { name: "ChatGPT", isSubscription: true } } },
    { id: "groq", name: "Groq", auth: { apiKey: { name: "key", login: {} } } },
  ],
  getModels: (p?: string) =>
    p === "anthropic" ? [model("claude-opus-5-5", 1_000_000), model("claude-haiku-4-5-20251001", 200_000), model("claude-haiku-4-5", 200_000)]
    : p === "deepseek" ? [model("deepseek-flash", 1_000_000)]
    : p === "openai-codex" ? [model("gpt-6-sol", 272_000)]
    : p === "groq" ? [model("llama", 128_000)] : [],
};
const keys = (stored: Record<string, string>): KeySource => ({
  get: async (p) => stored[p], set: async () => true, remove: async () => true, has: async (p) => p in stored,
});

describe("buildLeadCatalog", () => {
  it("gives real windows, sign-in billing, readiness, and drops dated ids", async () => {
    const c = await buildLeadCatalog(reg, keys({ anthropic: "oasis-oauth:1" }));
    expect(c[0]).toEqual({
      id: "anthropic", name: "Anthropic", billing: "subscription", ready: true,
      models: [{ id: "claude-opus-5-5", name: "claude-opus-5-5", window: 1_000_000 }, { id: "claude-haiku-4-5", name: "claude-haiku-4-5", window: 200_000 }],
    });
    expect(c.find((p) => p.id === "deepseek")).toMatchObject({ billing: "api", ready: false });
    expect(c.find((p) => p.id === "openai-codex")).toMatchObject({ billing: "subscription", ready: false });
    expect(c.some((p) => p.id === "groq")).toBe(false);
  });

  it("lists an extra provider once named, and a raw key bills by the token", async () => {
    const c = await buildLeadCatalog(reg, keys({ groq: "gsk_x" }), ["groq"]);
    expect(c[0]).toMatchObject({ id: "groq", billing: "api", ready: true });
  });
});
