import { describe, expect, it } from "vitest";
import { parseIdentities, pickIdentity } from "./vaultSetup.ts";

const OUT = `  1) 1111111111111111111111111111111111111111 "Developer ID Application: Acme (AAAA)"
  2) 2222222222222222222222222222222222222222 "Apple Development: me@example.com (BBBB)"
     2 valid identities found
`;

describe("vault identity", () => {
  it("parses identities and prefers Apple Development", () => {
    const list = parseIdentities(OUT);
    expect(list.map((i) => i.sha1[0])).toEqual(["1", "2"]);
    expect(pickIdentity(list)?.sha1[0]).toBe("2");
    expect(pickIdentity(list, "1111111111111111111111111111111111111111")?.sha1[0]).toBe("1");
    expect(pickIdentity(list, "acme")?.sha1[0]).toBe("1");
    expect(pickIdentity([])).toBeUndefined();
  });
});
