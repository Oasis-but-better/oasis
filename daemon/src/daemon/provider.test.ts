import { describe, expect, it } from "vitest";
import { piAiProviders } from "./provider.ts";

describe("piAiProviders", () => {
  const resolve = piAiProviders();
  it("defaults deepseek to deepseek-flash", () => {
    expect(resolve("deepseek").model.id).toBe("deepseek-flash");
  });
  it("picks a named model and rejects an unknown one", () => {
    expect(resolve("deepseek", "deepseek-v4-pro").model.id).toBe("deepseek-v4-pro");
    expect(() => resolve("deepseek", "nope")).toThrow(/no model nope/);
    expect(() => resolve("no-such-provider")).toThrow(/no model for provider/);
  });
});
