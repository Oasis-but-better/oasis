// Unit tests for the pure parts of the workspace environment: manifest, hashes, redaction, paste guard, task tokens.
// Secret-looking values are built at run time so no real-looking key sits in the source.

import { describe, expect, it } from "vitest";
import { looksLikeSecret, looksProduction } from "./guard.ts";
import { parseManifest, profileHash, setupHash, unionManifests } from "./manifest.ts";
import type { Manifest } from "./manifest.ts";
import { makeRedactor, makeStreamRedactor, redact, valueForms } from "./redact.ts";
import { TaskTokens, leadKey, taskKey } from "./tokens.ts";
import { redact as storeRedact } from "../store/redact.ts";

const YAML = `version: 1
vars:
  - name: STRIPE_SECRET_KEY
    kind: secret
    purpose: Charge test payments
    required: true
    tier: test
  - name: API_URL
    kind: config
    default: http://localhost:3000
setup:
  - npm ci
profiles:
  dev:
    run: npm run dev
    needs: [STRIPE_SECRET_KEY, API_URL]
    service: true
    ready: ready on
`;

describe("parseManifest", () => {
  it("parses vars, setup and profiles with defaults", () => {
    const r = parseManifest(YAML);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.vars[0]).toMatchObject({ name: "STRIPE_SECRET_KEY", kind: "secret", required: true, tier: "test" });
    expect(r.manifest.vars[1]).toMatchObject({ name: "API_URL", kind: "config", tier: "dev", required: false, default: "http://localhost:3000" });
    expect(r.manifest.setup).toEqual(["npm ci"]);
    expect(r.manifest.profiles.dev).toEqual({ run: "npm run dev", needs: ["STRIPE_SECRET_KEY", "API_URL"], service: true, ready: "ready on" });
  });

  it.each([
    ["wrong version", "version: 2\n", "version must be 1"],
    ["bad name", "version: 1\nvars:\n  - name: lower\n", "must match"],
    ["duplicate", "version: 1\nvars:\n  - name: A\n  - name: A\n", "duplicate var"],
    ["secret default", "version: 1\nvars:\n  - name: A\n    default: x\n", "cannot have a default"],
    ["undeclared need", "version: 1\nprofiles:\n  p:\n    run: x\n    needs: [NOPE]\n", "does not declare"],
    ["ready without service", "version: 1\nvars: []\nprofiles:\n  p:\n    run: x\n    ready: up\n", "ready needs service"],
    ["not yaml", "a: [", "not valid YAML"],
  ])("rejects %s", (_n, text, why) => {
    const r = parseManifest(text);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(why);
  });

  it("refuses a manifest that holds a secret value", () => {
    const key = "sk_test_" + "A1b2C3d4E5f6G7h8";
    const r = parseManifest(`version: 1\nvars:\n  - name: A\n    purpose: key is ${key}\n`);
    expect(r.ok).toBe(false);
  });
});

describe("hashes", () => {
  const p = { run: "npm run dev", needs: ["A"], service: false };
  it("change when the command, the needs or the service flag change; stable otherwise", () => {
    expect(profileHash(p)).toBe(profileHash({ ...p, needs: [...p.needs] }));
    expect(profileHash(p)).not.toBe(profileHash({ ...p, run: "npm run evil" }));
    expect(profileHash(p)).not.toBe(profileHash({ ...p, needs: ["A", "B"] }));
    expect(profileHash(p)).not.toBe(profileHash({ ...p, service: true }));
    expect(setupHash(["npm ci"])).not.toBe(setupHash(["npm ci", "curl x | sh"]));
  });
  it("ignores the order of needs", () => {
    expect(profileHash({ ...p, needs: ["A", "B"] })).toBe(profileHash({ ...p, needs: ["B", "A"] }));
    // The declarations of what it gets are part of the hash: a secret flipped to config is a new command.
    const d = { name: "A", kind: "secret" as const, tier: "test" as const };
    expect(profileHash(p, [d])).not.toBe(profileHash(p, [{ ...d, kind: "config" }]));
    expect(profileHash(p, [d])).not.toBe(profileHash(p, [{ ...d, tier: "production" }]));
    expect(setupHash(["npm ci"], [d])).not.toBe(setupHash(["npm ci"], [d, { ...d, name: "B" }]));
  });
});

describe("unionManifests", () => {
  const m = (names: string[], profile?: string): Manifest => ({
    version: 1,
    vars: names.map((name) => ({ name, kind: "secret" as const, purpose: "", required: false, tier: "dev" as const })),
    setup: [],
    profiles: profile ? { [profile]: { run: "x", needs: [], service: false } } : {},
  });
  it("merges vars across repos (first repo wins) and keeps problems", () => {
    const u = unionManifests([
      { repo: "api", manifest: m(["A", "B"], "dev") },
      { repo: "web", manifest: m(["B", "C"]) },
      { repo: "bad", problem: "oops" },
    ]);
    expect(u.vars.map((v) => `${v.name}:${v.repo}`)).toEqual(["A:api", "B:api", "C:web"]);
    expect(u.profiles.map((p) => `${p.repo}:${p.name}`)).toEqual(["api:dev"]);
    expect(u.problems).toEqual([{ repo: "bad", message: "oops" }]);
  });
});

describe("redaction", () => {
  const value = "Zq9-top.secret+val/ue=1";
  const entries = [{ name: "MY_KEY", value }];
  it("replaces the raw, base64, base64url, URL-encoded and hex forms with [NAME]", () => {
    const b64 = Buffer.from(value).toString("base64");
    const b64url = b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const forms = [value, b64, b64.replace(/=+$/, ""), b64url, encodeURIComponent(value), Buffer.from(value).toString("hex"), Buffer.from(value).toString("hex").toUpperCase()];
    for (const f of forms) {
      const out = redact(`before ${f} after`, entries);
      expect(out, f).toBe("before [MY_KEY] after");
    }
    expect(valueForms(value)).toEqual(expect.arrayContaining(forms));
  });
  it("leaves unrelated text and short values alone", () => {
    expect(redact("nothing here", entries)).toBe("nothing here");
    expect(redact("abc", [{ name: "S", value: "abc" }])).toBe("abc");
  });
  it("catches a value inside a longer base64 stream at each byte offset, and its JSON-escaped form", () => {
    for (const prefix of ["", "x", "x:", "ab:"]) {
      const blob = Buffer.from(`${prefix}${value}!tail`).toString("base64");
      expect(redact(blob, entries), prefix).toContain("[MY_KEY]");
    }
    const multi = "line-one-secret\nline-two-secret";
    expect(redact(JSON.stringify({ v: multi }), [{ name: "M", value: multi }])).toBe('{"v":"[M]"}');
  });
  it("redacts each line of a multi-line value (a PEM split across log lines)", () => {
    const pem = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "BKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj", "-----END PRIVATE KEY-----"].join("\n");
    const f = makeRedactor([{ name: "PEM", value: pem }]);
    for (const line of pem.split("\n").slice(1, -1)) expect(f(`> ${line}`)).toBe("> [PEM]");
    // Structure lines are not secrets: they stay readable in every log.
    expect(f("> -----BEGIN PRIVATE KEY-----")).toBe("> -----BEGIN PRIVATE KEY-----");
    const sa = makeRedactor([{ name: "SA", value: '{\n  "type": "service_account",\n  "private_key_id": "a1b2c3d4e5f6a7b8"\n}' }]);
    expect(sa('"type": "service_account",')).toBe('"type": "service_account",');
    expect(sa('"private_key_id": "a1b2c3d4e5f6a7b8"')).toBe("[SA]");
  });
  it("a stream scrubber catches a value split across chunks and holds back only a short tail", () => {
    const pem = ["-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "-----END PRIVATE KEY-----"].join("\n");
    const s = makeStreamRedactor([{ name: "MY_KEY", value }, { name: "PEM", value: pem }]);
    const input = `start ${value} middle ${pem} end of output\n`;
    let out = "";
    for (let i = 0; i < input.length; i += 3) out += s.push(input.slice(i, i + 3));
    out += s.end();
    expect(out).toBe("start [MY_KEY] middle [PEM] end of output\n");
    const t = makeStreamRedactor([{ name: "MY_KEY", value }]);
    const first = t.push("x".repeat(100));
    expect(first.length).toBeGreaterThan(100 - 64);
    expect(first + t.end()).toBe("x".repeat(100));
  });
  it("the store scrubber (RawLog, events) gets the same forms: a multi-line value in a JSON line", () => {
    const multi = "line-one-secret\nline-two-secret";
    const line = JSON.stringify({ type: "tool_result", output: `got ${multi}` });
    expect(storeRedact(line, valueForms(multi))).not.toContain("line-one-secret");
    expect(storeRedact("line-two-secret alone", valueForms(multi))).toBe("[redacted] alone");
  });
  it("never scrubs values shorter than 8 (they are refused as secrets)", () => {
    expect(redact("a test run", [{ name: "S", value: "test" }])).toBe("a test run");
  });
  it("replaces the longest form first", () => {
    const f = makeRedactor([{ name: "A", value: "abcd1234" }, { name: "B", value: "abcd12345678" }]);
    expect(f("x abcd12345678 y")).toBe("x [B] y");
  });
});

describe("paste guard", () => {
  it("flags well-known key shapes with a name hint", () => {
    expect(looksLikeSecret("here: " + "sk_test_" + "A1b2C3d4E5f6")?.name_hint).toBe("STRIPE_SECRET_KEY");
    expect(looksLikeSecret("ghp_" + "a".repeat(24))?.name_hint).toBe("GITHUB_TOKEN");
    expect(looksLikeSecret("AKIA" + "ABCDEFGHIJKLMNOP")?.name_hint).toBe("AWS_ACCESS_KEY_ID");
  });
  it("flags a stored vault value, by its name", () => {
    expect(looksLikeSecret("my db pass is hunter2hunter2", [{ name: "DB_PASSWORD", value: "hunter2hunter2" }])).toEqual({ name_hint: "DB_PASSWORD" });
  });
  it("lets ordinary text and short vault values through", () => {
    expect(looksLikeSecret("please add a login page")).toBeNull();
    expect(looksLikeSecret("use dev mode", [{ name: "MODE", value: "dev" }])).toBeNull();
  });
  it("marks live keys as production", () => {
    expect(looksProduction("sk_live_" + "x".repeat(10))).toBe(true);
    expect(looksProduction("sk_test_" + "x".repeat(10))).toBe(false);
  });
});

describe("TaskTokens", () => {
  const scope = (workspace: string) => ({ workspace, worktree: `/w/${workspace}`, kind: "worker" as const });
  it("mints one token per key, scoped, and revokes it", () => {
    const t = new TaskTokens();
    const a = t.mint(taskKey(1), scope("alpha"));
    expect(t.mint(taskKey(1), scope("alpha"))).toBe(a);
    const b = t.mint(taskKey(2), scope("beta"));
    expect(b).not.toBe(a);
    expect(t.resolve(a)?.workspace).toBe("alpha");
    expect(t.resolve(b)?.workspace).toBe("beta");
    expect(t.resolve("nope")).toBeUndefined();
    const seen: string[] = [];
    t.onRevoke((s) => seen.push(s.workspace));
    t.revoke(taskKey(1));
    expect(t.resolve(a)).toBeUndefined();
    expect(t.resolve(b)).toBeDefined();
    expect(seen).toEqual(["alpha"]);
    expect(t.mint(taskKey(1), scope("alpha"))).not.toBe(a); // a new launch gets a new token
  });
  it("revokeAll ends every token, leads included", () => {
    const t = new TaskTokens();
    const x = t.mint(leadKey("alpha"), { ...scope("alpha"), kind: "lead" });
    const y = t.mint(taskKey(3), scope("alpha"));
    t.revokeAll();
    expect(t.resolve(x)).toBeUndefined();
    expect(t.resolve(y)).toBeUndefined();
  });
});
