import { describe, expect, it } from "vitest";
import {
  authLabel, buildModelRows, buildProviderRows, defaultCompaction, filterRows, formatPrice, formatTokens, parseTokens, type Registry,
} from "./registry.ts";

const model = (id: string, contextWindow: number, cost = { input: 1, output: 4, cacheRead: 0.1 }) => ({ id, name: id, contextWindow, maxTokens: 8000, cost });

/** A fake registry: no pi-ai, no network. */
const fake: Registry = {
  getProviders: () => [
    { id: "deepseek", name: "DeepSeek", auth: { apiKey: { name: "DeepSeek key", login: () => 0 } } },
    { id: "anthropic", name: "Anthropic", auth: { apiKey: { name: "key", login: () => 0 }, oauth: { name: "Claude Pro/Max", isSubscription: true } } },
    { id: "openai-codex", name: "OpenAI Codex", auth: { oauth: { name: "ChatGPT Plus/Pro", isSubscription: true } } },
    { id: "openrouter", name: "OpenRouter", auth: { apiKey: { name: "key", login: () => 0 }, oauth: { name: "OpenRouter OAuth" } } },
    { id: "amazon-bedrock", name: "Amazon Bedrock", auth: { apiKey: { name: "ambient" } } },
    { id: "typesafe", name: "TypeSafe", auth: { apiKey: { name: "key", login: () => 0 } } },
  ],
  getModels: (p) =>
    ({
      deepseek: [model("deepseek-v4-pro", 1_000_000, { input: 1.32, output: 3.96, cacheRead: 0.044 }), model("deepseek-flash", 1_000_000, { input: 0.3, output: 1.2, cacheRead: 0.006 })],
      anthropic: [model("claude-a", 200_000), model("claude-b", 500_000)],
      "openai-codex": [model("gpt-codex", 400_000)],
      openrouter: [model("x/y", 128_000)],
      "amazon-bedrock": [model("nova", 300_000)],
      typesafe: [],
    })[p ?? ""] ?? [],
};

describe("provider rows", () => {
  const rows = buildProviderRows(fake);
  it("lists every provider that has models, sorted by name, with its auth column", () => {
    expect(rows.map((r) => r.id)).toEqual(["amazon-bedrock", "anthropic", "deepseek", "openai-codex", "openrouter"]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r.auth]));
    expect(by.deepseek).toBe("key");
    expect(by.anthropic).toBe("key · sign in (Claude Pro/Max)");
    expect(by["openai-codex"]).toBe("sign in (ChatGPT Plus/Pro)");
    expect(by.openrouter).toBe("key · sign in");
    expect(by["amazon-bedrock"]).toBe("env");
  });
  it("marks which auth a provider takes", () => {
    const codex = rows.find((r) => r.id === "openai-codex")!;
    expect(codex.key).toBe(false);
    expect(codex.oauth?.name).toBe("ChatGPT Plus/Pro");
    expect(rows.find((r) => r.id === "amazon-bedrock")!.key).toBe(false);
  });
  it("authLabel handles a provider with neither flag", () => {
    expect(authLabel({ id: "x", name: "x", auth: {} })).toBe("");
  });
});

describe("filter", () => {
  const rows = buildProviderRows(fake);
  it("matches name or id, ignoring case", () => {
    expect(filterRows(rows, "deep").map((r) => r.id)).toEqual(["deepseek"]);
    expect(filterRows(rows, "CODEX").map((r) => r.id)).toEqual(["openai-codex"]);
    expect(filterRows(rows, "bedrock").map((r) => r.id)).toEqual(["amazon-bedrock"]);
  });
  it("an empty query keeps everything; no match gives nothing", () => {
    expect(filterRows(rows, "  ")).toHaveLength(rows.length);
    expect(filterRows(rows, "zzz")).toEqual([]);
  });
});

describe("model rows", () => {
  it("shows window, max output and price, and marks the default", () => {
    const rows = buildModelRows(fake, "deepseek");
    expect(rows.map((r) => [r.id, r.isDefault])).toEqual([["deepseek-v4-pro", false], ["deepseek-flash", true]]);
    expect(rows[1]).toMatchObject({ window: 1_000_000, maxOutput: 8000, price: { input: 0.3, cached: 0.006, output: 1.2 } });
    expect(formatPrice(rows[1]!.price)).toBe("$0.3 · $0.006 · $1.20");
    expect(formatPrice(rows[0]!.price)).toBe("$1.32 · $0.044 · $3.96");
  });
  it("without a known default, the first model is the default", () => {
    expect(buildModelRows(fake, "anthropic").map((r) => r.isDefault)).toEqual([true, false]);
  });
});

describe("compaction", () => {
  it("defaults to 80% of the window", () => {
    expect(defaultCompaction(1_000_000)).toBe(800_000);
    expect(defaultCompaction(200_000)).toBe(160_000);
    expect(defaultCompaction(128_001)).toBe(102_400);
  });
  it("parses token counts", () => {
    expect(parseTokens("800000")).toBe(800_000);
    expect(parseTokens("800k")).toBe(800_000);
    expect(parseTokens(" 0.8M ")).toBe(800_000);
    expect(parseTokens("0")).toBeUndefined();
    expect(parseTokens("abc")).toBeUndefined();
    expect(parseTokens("-5")).toBeUndefined();
  });
  it("formats token counts", () => {
    expect(formatTokens(1_000_000)).toBe("1M");
    expect(formatTokens(384_000)).toBe("384k");
    expect(formatTokens(800)).toBe("800");
  });
});
