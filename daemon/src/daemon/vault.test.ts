import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Runner, RunResult } from "../cli/runner.ts";
import { OASIS_SCOPE, memoryKeySource, migrateLegacyKeys, vaultKeySource } from "./keys.ts";
import { vaultCheck } from "./readiness.ts";
import { FALLBACK_ACCOUNT, FALLBACK_SERVICE, VAULT_FILE, createMemoryVault, decryptVault, openVault } from "./vault.ts";

const dirs: string[] = [];
const tmp = () => (dirs[dirs.push(mkdtempSync(join(tmpdir(), "vault-"))) - 1] as string);
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" });
const no: RunResult = { code: 1, stdout: "", stderr: "" };

/** A fake `security` (the fallback item) and a fake helper that releases `helperKey` (or refuses). */
function fakeRunner(opts: { helperKey?: Buffer; helperPath?: string; keychain?: Map<string, string> }): Runner & { keychain: Map<string, string> } {
  const keychain = opts.keychain ?? new Map<string, string>();
  return {
    keychain,
    async run(cmd, args, o) {
      if (cmd === opts.helperPath) return opts.helperKey ? ok(JSON.stringify({ ok: true, key: opts.helperKey.toString("base64") }) + "\n") : ok('{"ok":false,"error":"refused"}\n');
      if (cmd !== "security") return no;
      const key = (s: string, a: string) => `${s}/${a}`;
      if (args[0] === "-i") {
        const m = /-s "([^"]*)" -a "([^"]*)" -w "([^"]*)"/.exec(o?.input ?? "");
        if (!m) return no;
        keychain.set(key(m[1]!, m[2]!), m[3]!);
        return ok();
      }
      const s = args[args.indexOf("-s") + 1]!;
      const a = args[args.indexOf("-a") + 1]!;
      if (args[0] === "find-generic-password") return keychain.has(key(s, a)) ? ok(args.includes("-w") ? keychain.get(key(s, a)) + "\n" : "") : no;
      if (args[0] === "delete-generic-password") return keychain.delete(key(s, a)) ? ok() : no;
      return no;
    },
  };
}

describe("vault", () => {
  it("round-trips values through vault.enc and keeps them off disk in plain text", async () => {
    const dir = tmp();
    const helper = join(dir, "oasis-vault");
    writeFileSync(helper, "");
    const key = randomBytes(32);
    const run = fakeRunner({ helperKey: key, helperPath: helper });
    const v = await openVault({ dataDir: dir, runner: run, helperPath: helper });
    expect(v.protection).toBe("helper");
    v.set("ws1", "STRIPE_KEY", "sk_test_supersecretvalue", { tier: "test", by: "app" });
    v.set(OASIS_SCOPE, "groq", "gsk_abc");
    expect(readFileSync(join(dir, VAULT_FILE)).toString("latin1")).not.toContain("supersecret");
    expect((statSync(join(dir, VAULT_FILE)).mode & 0o777).toString(8)).toBe("600");

    const again = await openVault({ dataDir: dir, runner: run, helperPath: helper });
    expect(again.get("ws1", "STRIPE_KEY")).toBe("sk_test_supersecretvalue");
    expect(again.list("ws1")).toEqual([{ name: "STRIPE_KEY", set_at: expect.any(String), tier: "test" }]);
    expect(JSON.stringify(again.list("ws1"))).not.toContain("supersecret");
    expect(again.values().sort()).toEqual(["gsk_abc", "sk_test_supersecretvalue"]);
    again.remove("ws1", "STRIPE_KEY");
    expect(again.get("ws1", "STRIPE_KEY")).toBeUndefined();
    expect(again.list("ws1")).toEqual([]);
  });

  it("writes atomically: no temp file is left and a wrong key reads nothing", async () => {
    const dir = tmp();
    const helper = join(dir, "h");
    writeFileSync(helper, "");
    const key = randomBytes(32);
    const v = await openVault({ dataDir: dir, runner: fakeRunner({ helperKey: key, helperPath: helper }), helperPath: helper });
    v.set("a", "X", "1");
    v.set("a", "Y", "2");
    expect(readdirSync(dir).filter((f) => f.includes(".tmp"))).toEqual([]);
    const file = readFileSync(join(dir, VAULT_FILE));
    expect(decryptVault(file, key)?.a?.X?.value).toBe("1");
    expect(decryptVault(file, randomBytes(32))).toBeUndefined();
    file[file.length - 1] = (file[file.length - 1] ?? 0) ^ 1; // tampered
    expect(decryptVault(file, key)).toBeUndefined();
  });

  it("falls back to a Keychain item when the helper is missing or refuses", async () => {
    const dir = tmp();
    const run = fakeRunner({});
    const v = await openVault({ dataDir: dir, runner: run, helperPath: join(dir, "missing") });
    expect(v.protection).toBe("keychain-fallback");
    expect(run.keychain.has(`${FALLBACK_SERVICE}/${FALLBACK_ACCOUNT}`)).toBe(true);
    v.set("oasis", "groq", "gsk_1");
    const again = await openVault({ dataDir: dir, runner: run, helperPath: join(dir, "missing") });
    expect(again.get("oasis", "groq")).toBe("gsk_1");

    const helper = join(dir, "refuser");
    writeFileSync(helper, "");
    const refused = await openVault({ dataDir: dir, runner: fakeRunner({ helperPath: helper, keychain: run.keychain }), helperPath: helper });
    expect(refused.protection).toBe("keychain-fallback");
    expect(refused.get("oasis", "groq")).toBe("gsk_1");
  });

  it("re-keys a fallback vault when the helper appears, then drops the fallback item", async () => {
    const dir = tmp();
    const run = fakeRunner({});
    const fb = await openVault({ dataDir: dir, runner: run });
    fb.set("oasis", "groq", "gsk_1");
    const helper = join(dir, "h");
    writeFileSync(helper, "");
    const key = randomBytes(32);
    const v = await openVault({ dataDir: dir, runner: fakeRunner({ helperKey: key, helperPath: helper, keychain: run.keychain }), helperPath: helper });
    expect(v.protection).toBe("helper");
    expect(v.get("oasis", "groq")).toBe("gsk_1");
    expect(run.keychain.size).toBe(0);
    expect(decryptVault(readFileSync(join(dir, VAULT_FILE)), key)?.oasis?.groq?.value).toBe("gsk_1");
  });

  it("goes memory-only, leaving the file alone, when no key opens it", async () => {
    const dir = tmp();
    const helper = join(dir, "h");
    writeFileSync(helper, "");
    await openVault({ dataDir: dir, runner: fakeRunner({ helperKey: randomBytes(32), helperPath: helper }), helperPath: helper }).then((v) => v.set("a", "X", "1"));
    const before = readFileSync(join(dir, VAULT_FILE));
    const v = await openVault({ dataDir: dir, runner: fakeRunner({ helperKey: randomBytes(32), helperPath: helper }), helperPath: helper });
    expect(v.protection).toBe("memory");
    v.set("a", "Z", "3");
    expect(readFileSync(join(dir, VAULT_FILE)).equals(before)).toBe(true);
  });

  it("memory vault works and reports its protection", () => {
    const v = createMemoryVault();
    v.set("w", "A", "x");
    expect(v.get("w", "A")).toBe("x");
    expect(v.protection).toBe("memory");
  });
});

describe("legacy key migration", () => {
  it("copies Keychain items into the vault scope, verifies, and deletes them", async () => {
    const vault = (await openVault({ dataDir: tmp(), runner: fakeRunner({}) }));
    const legacy = memoryKeySource({ groq: "gsk_a gsk_b", deepseek: "sk-d" });
    const moved = await migrateLegacyKeys(legacy, vault, ["deepseek", "groq", "apns-key"]);
    expect(moved.sort()).toEqual(["deepseek", "groq"]);
    expect(vault.get(OASIS_SCOPE, "groq")).toBe("gsk_a gsk_b");
    expect(await legacy.has("groq")).toBe(false);
    const keys = vaultKeySource(vault);
    expect(await keys.get("deepseek")).toBe("sk-d");
    expect(await keys.has("apns-key")).toBe(false);
    expect(await keys.set("x", "y")).toBe(true);
    expect(await keys.remove("x")).toBe(true);
  });

  it("keeps the Keychain copy when the vault is memory only", async () => {
    const legacy = memoryKeySource({ groq: "g" });
    expect(await migrateLegacyKeys(legacy, createMemoryVault(), ["groq"])).toEqual([]);
    expect(await legacy.has("groq")).toBe(true);
  });
});

describe("vault readiness", () => {
  it("is ok when locked by the helper, warns otherwise", () => {
    expect(vaultCheck("helper")).toMatchObject({ id: "vault", status: "ok", detail: "Locked by oasis-vault" });
    expect(vaultCheck("keychain-fallback")).toMatchObject({ status: "warn", detail: "Keychain fallback: no signing identity" });
    expect(vaultCheck("keychain-fallback").hint).toBeTruthy();
    expect(vaultCheck("memory").status).toBe("warn");
  });
});
