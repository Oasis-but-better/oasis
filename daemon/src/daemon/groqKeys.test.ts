import { describe, expect, it } from "vitest";
import { groqKeys } from "./daemon.ts";

describe("groqKeys", () => {
  it("splits one stored value into pooled keys", () => {
    expect(groqKeys("gsk_a, gsk_b\ngsk_c gsk_a")).toEqual([
      { id: "groq.1", key: "gsk_a" },
      { id: "groq.2", key: "gsk_b" },
      { id: "groq.3", key: "gsk_c" },
    ]);
  });
  it("returns none for an empty or missing value", () => {
    expect(groqKeys("  ")).toEqual([]);
    expect(groqKeys(undefined)).toEqual([]);
  });
});
