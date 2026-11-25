import { numberCriteria } from "./service.ts";
import { describe, expect, it } from "vitest";
import { criteriaTicks } from "./prContent.ts";

describe("criteriaTicks", () => {
  it("reads numbered task-list items and ignores unnumbered ones", () => {
    const body = [
      "## Acceptance criteria",
      "- [x] 1. Minus button centred: screenshot",
      "- [ ] 2. Plates show a tick: not done",
      "* [X] 3) Cardio step removed",
      "- [x] tidy imports",
    ].join("\n");
    expect([...criteriaTicks(body)]).toEqual([[1, true], [2, false], [3, true]]);
  });
});

describe("numberCriteria", () => {
  it("numbers by position and drops the plan's own numbers", () => {
    expect(numberCriteria(["0. Order of work", "Reference shots", "1) Dumbbell minus"])).toEqual(["1. Order of work", "2. Reference shots", "3. Dumbbell minus"]);
  });
});
