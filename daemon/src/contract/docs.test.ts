// docs/protocol.md is the contract: every command and entity the code knows must be named in it.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { COMMAND_NAMES } from "./commands.ts";
import { ENTITY_NAMES } from "./entities.ts";

const doc = readFileSync(new URL("../../../docs/protocol.md", import.meta.url), "utf8");

describe("docs/protocol.md", () => {
  it.each([...COMMAND_NAMES])("names command %s", (name) => {
    expect(doc, `docs/protocol.md must mention \`${name}\``).toContain(`\`${name}\``);
  });
  it.each([...ENTITY_NAMES])("names entity %s", (name) => {
    expect(doc, `docs/protocol.md must mention \`${name}\``).toContain(`\`${name}\``);
  });
});
