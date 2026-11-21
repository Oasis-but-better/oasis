import { describe, expect, it } from "vitest";
import { apiKeyOnly, isOAuthMarker, keychainCredentialStore } from "./credentials.ts";
import { memoryKeySource } from "./keys.ts";

const oauth = (access: string) => ({ type: "oauth" as const, access, refresh: "r".repeat(300), expires: 1_900_000_000_000 });

describe("keychain credential store", () => {
  it("reads a raw key as an api_key credential", async () => {
    const store = keychainCredentialStore(memoryKeySource({ deepseek: "sk-1" }));
    expect(await store.read("deepseek")).toEqual({ type: "api_key", key: "sk-1" });
    expect(await store.read("nope")).toBeUndefined();
  });

  it("stores an OAuth credential in chunks under a marker and reads it back", async () => {
    const keys = memoryKeySource();
    const store = keychainCredentialStore(keys);
    const cred = oauth("a".repeat(5000));
    await store.modify("openai-codex", async () => cred);
    const marker = await keys.get("openai-codex");
    expect(isOAuthMarker(marker)).toBe(true);
    expect(apiKeyOnly(marker)).toBeUndefined();
    expect(await keys.get("openai-codex.oauth.0")).toHaveLength(2000);
    expect(await store.read("openai-codex")).toEqual(cred);
  });

  it("modify sees the current credential and a refresh replaces it, dropping unused chunks", async () => {
    const keys = memoryKeySource();
    const store = keychainCredentialStore(keys);
    await store.modify("p", async () => oauth("a".repeat(5000)));
    await store.modify("p", async (cur) => (cur?.type === "oauth" ? oauth("short") : undefined));
    expect(await store.read("p")).toMatchObject({ type: "oauth", access: "short" });
    expect(await keys.has("p.oauth.1")).toBe(false);
  });

  it("an API key replaces an OAuth sign-in, and delete clears everything", async () => {
    const keys = memoryKeySource();
    const store = keychainCredentialStore(keys, () => ["p"]);
    await store.modify("p", async () => oauth("tok"));
    await store.modify("p", async () => ({ type: "api_key", key: "sk-2" }));
    expect(await keys.get("p")).toBe("sk-2");
    expect(await keys.has("p.oauth.0")).toBe(false);
    expect(await store.list()).toEqual([{ providerId: "p", type: "api_key" }]);
    await store.delete("p");
    expect(await store.read("p")).toBeUndefined();
  });

  it("apiKeyOnly passes a raw key and hides an OAuth marker", () => {
    expect(apiKeyOnly("sk-1")).toBe("sk-1");
    expect(apiKeyOnly(undefined)).toBeUndefined();
    expect(apiKeyOnly("oasis-oauth:2")).toBeUndefined();
  });
});
