import { describe, expect, it } from "vitest";
import type { WorkerCliStatus } from "../contract/index.ts";
import { buildLeadCatalog, defaultLeadProvider, mergeLeadCatalogs, vendorLeadCatalog } from "./catalog.ts";
import type { KeySource } from "./keys.ts";
import type { Registry } from "../tui/registry.ts";

const model = (id: string, contextWindow: number) => ({ id, contextWindow, maxTokens: 1, cost: { input: 0, output: 0, cacheRead: 0 } });
const reg: Registry = {
  getProviders: () => [
    { id: "anthropic", name: "Anthropic", auth: { apiKey: { name: "key", login: {} } } },
    { id: "deepseek", name: "DeepSeek", auth: { apiKey: { name: "key", login: {} } } },
    { id: "openai-codex", name: "ChatGPT", auth: {} },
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
  it("gives real windows, api billing, readiness, and drops dated ids", async () => {
    const c = await buildLeadCatalog(reg, keys({ anthropic: "sk-ant-x" }));
    expect(c[0]).toEqual({
      id: "anthropic", name: "Anthropic", billing: "api", ready: true,
      models: [{ id: "claude-opus-5-5", name: "claude-opus-5-5", window: 1_000_000 }, { id: "claude-haiku-4-5", name: "claude-haiku-4-5", window: 200_000 }],
    });
    expect(c.find((p) => p.id === "deepseek")).toMatchObject({ billing: "api", ready: false });
    // A sign-in-only provider is not listed: Oasis's own agent takes API keys only.
    expect(c.some((p) => p.id === "openai-codex")).toBe(false);
    expect(c.some((p) => p.id === "groq")).toBe(false);
  });

  it("a leftover OAuth marker is not a key: the provider is not ready", async () => {
    const c = await buildLeadCatalog(reg, keys({ anthropic: "oasis-oauth:1" }));
    expect(c.find((p) => p.id === "anthropic")).toMatchObject({ billing: "api", ready: false });
  });

  it("lists an extra provider once named, and a raw key bills by the token", async () => {
    const c = await buildLeadCatalog(reg, keys({ groq: "gsk_x" }), ["groq"]);
    expect(c[0]).toMatchObject({ id: "groq", billing: "api", ready: true });
  });
});

describe("vendor leads", () => {
  const cli = (provider: WorkerCliStatus["provider"], signed_in: boolean, installed = true): WorkerCliStatus =>
    ({ provider, installed, signed_in, checked_at: "2026-11-25T00:00:00Z", ...(provider === "codex" ? { models: [{ id: "gpt-6", name: "GPT-6" }] } : {}) });

  it("lists installed CLIs with a runtime, CLI default first, signed-in as ready", () => {
    const v = vendorLeadCatalog([cli("codex", true), cli("claude-code", false), cli("kimi", true), cli("antigravity", true, false)], (p) => p !== "kimi");
    expect(v.map((p) => p.id)).toEqual(["claude-code", "codex"]);
    expect(v[1]).toMatchObject({ name: "Codex", billing: "subscription", ready: true, runtime: "vendor" });
    expect(v[1]!.models.map((m) => m.id)).toEqual(["default", "gpt-6"]);
  });

  it("defaults to Claude Code when signed in, else a ready vendor, else a ready API provider", async () => {
    const pi = await buildLeadCatalog(reg, keys({ deepseek: "sk-x" }));
    const all = (clis: WorkerCliStatus[]) => mergeLeadCatalogs(vendorLeadCatalog(clis, () => true), pi);
    expect(defaultLeadProvider(all([cli("codex", true), cli("claude-code", true)]))).toBe("claude-code");
    expect(defaultLeadProvider(all([cli("codex", true), cli("claude-code", false)]))).toBe("codex");
    expect(defaultLeadProvider(all([cli("claude-code", false)]))).toBe("deepseek");
    expect(defaultLeadProvider(mergeLeadCatalogs([], []))).toBeUndefined();
  });
});
