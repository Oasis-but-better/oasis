import { describe, expect, it } from "vitest";
import { checkModel, modelArgs, validModel } from "./model.ts";

describe("worker model flags", () => {
  it("builds each CLI's own flag, and none when no model is chosen", () => {
    expect(modelArgs("claude-code", "opus")).toEqual(["--model", "opus"]);
    expect(modelArgs("codex", "gpt-5.6-terra")).toEqual(["-m", "gpt-5.6-terra"]);
    expect(modelArgs("antigravity", "claude-sonnet-4-6")).toEqual([]); // ACP session/set_model, not a flag
    expect(modelArgs("claude-code", undefined)).toEqual([]);
    expect(modelArgs("codex", "")).toEqual([]);
  });

  it("accepts real ids and refuses anything that could act as a flag or a second argument", () => {
    for (const ok of ["opus", "claude-opus-4-6-thinking", "gpt-5.6-terra", "claude-sonnet-4-5[1m]"]) expect(validModel(ok)).toBe(true);
    for (const bad of ["--help", "-m", "a b", "x;rm", "", "a\nb"]) expect(validModel(bad)).toBe(false);
    expect(checkModel("  sonnet ")).toBe("sonnet");
    expect(checkModel("   ")).toBeUndefined();
    expect(() => checkModel("--oops")).toThrow(/bad model id/);
  });
});
