import { describe, expect, it } from "vitest";
import { apiKeyOnly, keychainCredentialStore } from "./credentials.ts";
import { memoryKeySource } from "./keys.ts";

const oauth = (access: string) => ({ type: "oauth" as const, access, refresh: "r".repeat(300), expires: 1_900_000_000_000 });

describe("keychain credential store", () => {
  it("reads a raw key as an api_key credential", async () => {
    const store = keychainCredentialStore(memoryKeySource({ deepseek: "sk-1" }));
    expect(await store.read("deepseek")).toEqual({ type: "api_key", key: "sk-1" });
    expect(await store.read("nope")).toBeUndefined();
  });

  it("never yields a stored OAuth credential and refuses to write one", async () => {
    const keys = memoryKeySource({ "openai-codex": "oasis-oauth:2", "openai-codex.oauth.0": "x", "openai-codex.oauth.1": "y" });
    const store = keychainCredentialStore(keys, () => ["openai-codex"]);
    expect(await store.read("openai-codex")).toBeUndefined();
    expect(await store.list()).toEqual([]);
    await expect(store.modify("p", async () => oauth("tok"))).rejects.toThrow(/API keys only; subscriptions run in their own CLI/);
    expect(await keys.has("p")).toBe(false);
  });

  it("an API key replaces a leftover OAuth sign-in, and delete clears everything", async () => {
    const keys = memoryKeySource({ p: "oasis-oauth:2", "p.oauth.0": "x", "p.oauth.1": "y" });
    const store = keychainCredentialStore(keys, () => ["p"]);
    await store.modify("p", async () => ({ type: "api_key", key: "sk-2" }));
    expect(await keys.get("p")).toBe("sk-2");
    expect(await keys.has("p.oauth.0")).toBe(false);
    expect(await store.list()).toEqual([{ providerId: "p", type: "api_key" }]);
    await store.delete("p");
    expect(await store.read("p")).toBeUndefined();
  });

  it("delete still cleans the chunks of a leftover OAuth sign-in", async () => {
    const keys = memoryKeySource({ p: "oasis-oauth:2", "p.oauth.0": "x", "p.oauth.1": "y" });
    await keychainCredentialStore(keys).delete("p");
    expect(await keys.has("p")).toBe(false);
    expect(await keys.has("p.oauth.1")).toBe(false);
  });

  it("apiKeyOnly passes a raw key and hides an OAuth marker", () => {
    expect(apiKeyOnly("sk-1")).toBe("sk-1");
    expect(apiKeyOnly(undefined)).toBeUndefined();
    expect(apiKeyOnly("oasis-oauth:2")).toBeUndefined();
  });
});
