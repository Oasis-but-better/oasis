import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ENV_KEY_RE } from "../contract/guards.ts";
import { GitHub } from "../github/gh.ts";
import { commitFile, fakeGh, makeRemote, sh, tmp } from "../github/testkit.ts";
import {
  discoverEnvFiles, encodeValue, envFiles, envSummary, parseDotenv, resolveEnvTarget, revealEnv, seedEnvFromTemplates, serializeDotenv,
  setDotenvValues, setEnv, templateEnv, validateEnvContent,
} from "./env.ts";
import { WorkspaceManager } from "./manager.ts";

const FIXTURE = [
  "# comment", "", "export A=1", "B='single $x'", 'C="dq \\"q\\" \\\\ tab\\t"', "D=bare # inline", "M='line1", "line2'", "W=win\r",
  "  SPACED = v ", "A=2", "not a pair", 'U="never closed', "LAST=end",
].join("\n");

describe("parseDotenv", () => {
  it("round-trips every input byte for byte", () => {
    for (const t of [FIXTURE, FIXTURE + "\n", "", "\n", "A=1\r\nB=2\r\n", "K='a\nb"]) expect(serializeDotenv(parseDotenv(t))).toBe(t);
  });

  it("reads values, exports, multiline, inline comments and the last repeated key", () => {
    const pairs = parseDotenv(FIXTURE).filter((l) => l.kind === "pair");
    const v = Object.fromEntries(pairs.map((l) => [l.key + (l.exported ? "!" : ""), l.value]));
    expect(v).toMatchObject({ "A!": "1", B: "single $x", C: 'dq "q" \\ tab\t', D: "bare", M: "line1\nline2", W: "win", SPACED: "v", A: "2", LAST: "end" });
    expect(pairs.some((l) => l.key === "U")).toBe(false);
  });

  it("reads dotted keys, and the writer and guards accept them", () => {
    expect(parseDotenv("DOT.KEY=1")[0]).toMatchObject({ kind: "pair", key: "DOT.KEY", value: "1" });
    expect(serializeDotenv(setDotenvValues(parseDotenv("DOT.KEY=1\n"), { "DOT.KEY": "2", "A.B": "c" }))).toBe("DOT.KEY=2\nA.B=c\n");
    expect(ENV_KEY_RE.test("DOT.KEY")).toBe(true);
    expect(ENV_KEY_RE.test(".DOT")).toBe(false);
  });

  it("treats a # after the equals sign and a space as an empty value", () => {
    expect(parseDotenv("K= # fill me")[0]).toMatchObject({ value: "" });
  });
});

describe("setDotenvValues", () => {
  const apply = (t: string, v: Record<string, string | null>) => serializeDotenv(setDotenvValues(parseDotenv(t), v));

  it("replaces every line of the key, keeps export, comments and order, appends new keys", () => {
    expect(apply("# c\nexport A=1\nB=2\nA=3\n", { A: "x y", N: "new" })).toBe("# c\nexport A='x y'\nB=2\nA='x y'\nN=new\n");
  });
  it("keeps an inline comment when the value changes", () => {
    expect(apply("A=1 # note\nB='q' # q note\nC= # empty\nD=a#b\n", { A: "x", B: "y", C: "z", D: "e" })).toBe("A=x # note\nB=y # q note\nC=z # empty\nD=e\n");
  });
  it("removes keys set to null and leaves other lines byte-identical", () => {
    expect(apply("A=1\r\nB='k'\r\n# c\r\n", { A: null })).toBe("B='k'\r\n# c\r\n");
  });
  it("appends after a final line with no newline", () => {
    expect(apply("A=1", { B: "2" })).toBe("A=1\nB=2");
    expect(apply("", { B: "2" })).toBe("B=2\n");
  });
  it("rejects bad keys, NUL, big values and too many keys without echoing a value", () => {
    expect(() => setDotenvValues([], { "a b": "1" })).toThrow("bad env key");
    expect(() => setDotenvValues([], { A: "x\0y" })).toThrow(/NUL/);
    expect(() => setDotenvValues([], { A: "x".repeat(64 * 1024 + 1) })).toThrow(/64 KiB/);
    expect(() => setDotenvValues([], Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`K${i}`, "1"])))).toThrow(/too many/);
  });
  it("encodeValue output parses back to the same value", () => {
    for (const v of ["", "plain", "a b", "it's", "back\\slash", "multi\nline", 'q"uote', "mix ' \" \\ \n", "#hash", "a=b", "tab\t"]) {
      const l = parseDotenv(`K=${encodeValue(v)}`)[0];
      expect(l).toMatchObject({ kind: "pair", value: v });
    }
  });
});

let dir: string;
const write = (rel: string, text: string) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
beforeEach(() => {
  dir = tmp("oasis-env-");
  sh(dir, "init", "-b", "main");
  write(".gitignore", "/.env\n");
  commitFile(dir, ".env.example", "A=\nB=\n");
});

describe("discoverEnvFiles", () => {
  it("finds templates and bare .env to depth 2, skipping node_modules, venv, dot folders and symlinks", async () => {
    write("api/.env.sample", "X=\n");
    write("api/deep/.env.template", "Y=\n");
    write("api/deep/deeper/.env.example", "Z=\n");
    write("node_modules/p/.env.example", "N=\n");
    write("venv/.env.example", "N=\n");
    write(".hidden/.env.example", "N=\n");
    write("solo/.env", "S=1\n");
    write("real/.env.example", "R=\n");
    symlinkSync(join(dir, "real"), join(dir, "link"));
    write(".env.sample", "ignored: example wins\n");
    expect(await discoverEnvFiles(dir)).toEqual([
      { path: ".env", template: ".env.example" },
      { path: "api/.env", template: "api/.env.sample" },
      { path: "api/deep/.env", template: "api/deep/.env.template" },
      { path: "real/.env", template: "real/.env.example" },
      { path: "solo/.env" },
    ]);
  });
  it("caps at 20 files", async () => {
    for (let i = 0; i < 25; i++) write(`d${String(i).padStart(2, "0")}/.env.example`, "A=\n");
    expect(await discoverEnvFiles(dir)).toHaveLength(20);
  });
});

describe("resolveEnvTarget", () => {
  it("refuses traversal, .git, absolute paths, other names and symlink escapes", async () => {
    const out = tmp("oasis-env-out-");
    symlinkSync(out, join(dir, "esc"));
    writeFileSync(join(out, ".env"), "S=1\n");
    mkdirSync(join(dir, "ln"));
    symlinkSync(join(out, ".env"), join(dir, "ln", ".env"));
    for (const rel of ["../.env", "a/../../.env", ".git/.env", "x/.git/.env", "/etc/.env", ".env.local", "foo", "esc/.env", "ln/.env", "missing/.env", ""]) {
      await expect(resolveEnvTarget(dir, rel), rel).rejects.toThrow(`path not allowed: ${rel}`);
    }
    await expect(resolveEnvTarget(dir, ".env")).resolves.toMatchObject({ rel: ".env" });
  });
  it("refuses .git by any case and through an in-repo symlink to it", async () => {
    mkdirSync(join(dir, ".git"), { recursive: true });
    symlinkSync(join(dir, ".git"), join(dir, "alias"));
    for (const rel of [".GIT/.env", ".Git/.env", "alias/.env"]) {
      await expect(resolveEnvTarget(dir, rel), rel).rejects.toThrow(`path not allowed: ${rel}`);
    }
  });
});

describe("status and symlinks", () => {
  it("never reads key names through a symlinked .env", async () => {
    const out = tmp("oasis-env-out-");
    writeFileSync(join(out, "real.env"), "OUTSIDE_KEY=1\n");
    writeFileSync(join(dir, ".env.example"), "A=\n");
    symlinkSync(join(out, "real.env"), join(dir, ".env"));
    const keys = (await envFiles(dir)).flatMap((f) => f.keys.map((k) => k.key));
    expect(keys).not.toContain("OUTSIDE_KEY");
  });
});

describe("setEnv", () => {
  it("writes mode 0600, creates the file, keeps comments, reports key flags without values", async () => {
    const f = await setEnv(dir, { path: ".env", values: { A: "secret-one" } });
    expect(f).toMatchObject({ path: ".env", template: ".env.example", exists: true, ignored: true, tracked: false });
    expect(f.keys).toEqual([
      { key: "A", set: true, in_template: true, in_env: true },
      { key: "B", set: false, in_template: true, in_env: false },
    ]);
    expect(JSON.stringify(f)).not.toContain("secret-one");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    writeFileSync(join(dir, ".env"), "# keep\nexport A=1\nB=2\n", { mode: 0o644 });
    await setEnv(dir, { path: ".env", values: { A: "new", B: null, C: "c" } });
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("# keep\nexport A=new\nC=c\n");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    expect(Object.keys(await revealEnv(dir, ".env").then((r) => r.values))).toEqual(["A", "C"]);
  });
  it("unsetting keys of a missing .env writes nothing", async () => {
    rmSync(join(dir, ".env"), { force: true });
    const f = await setEnv(dir, { path: ".env", values: { A: null } });
    expect(existsSync(join(dir, ".env"))).toBe(false);
    expect(f.exists).toBe(false);
  });
  it("fails env_tracked for a tracked .env", async () => {
    writeFileSync(join(dir, ".gitignore"), "");
    commitFile(dir, "sub/.env", "A=1\n");
    await expect(setEnv(dir, { path: "sub/.env", values: { A: "2" } })).rejects.toThrow("env_tracked: sub/.env is tracked by git");
  });
  it("fails env_not_ignored, then writes with exclude and records /<rel> once in info/exclude", async () => {
    mkdirSync(join(dir, "svc"));
    await expect(setEnv(dir, { path: "svc/.env", values: { A: "1" } })).rejects.toThrow("env_not_ignored: svc/.env is not ignored by git");
    expect(existsSync(join(dir, "svc/.env"))).toBe(false);
    await setEnv(dir, { path: "svc/.env", values: { A: "1" }, exclude: true });
    await setEnv(dir, { path: "svc/.env", values: { A: "2" }, exclude: true });
    const exclude = readFileSync(join(dir, ".git/info/exclude"), "utf8").split("\n").filter((l) => l === "/svc/.env");
    expect(exclude).toHaveLength(1);
    expect(readFileSync(join(dir, "svc/.env"), "utf8")).toBe("A=2\n");
    expect(sh(dir, "status", "--porcelain")).not.toContain("svc");
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("/.env\n");
  });
  it("replaces the whole file with content: comments and order as typed, mode 0600", async () => {
    writeFileSync(join(dir, ".env"), "A=old\n", { mode: 0o644 });
    const typed = "# db\nexport A=1\n\n# note\nB='two words'\nM=\"l1\nl2\"\n";
    const f = await setEnv(dir, { path: ".env", content: typed });
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(typed);
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    expect(f.keys.map((k) => k.key)).toEqual(["A", "B", "M"]);
    expect(JSON.stringify(f)).not.toContain("two words");
    rmSync(join(dir, ".env"));
    await setEnv(dir, { path: ".env", content: "N=1\n" });
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("N=1\n");
  });
  it("refuses bad content without echoing it, and keeps the file", async () => {
    writeFileSync(join(dir, ".env"), "A=1\n");
    const bad = async (content: string, msg: string) => {
      const e = await setEnv(dir, { path: ".env", content }).catch((x: Error) => x);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toContain(msg);
      expect((e as Error).message).not.toContain("secretish");
    };
    await bad("A=1\nsecretish+x/y=2\n", "line 2: a key must start");
    await bad("# c\nsecretish words\n", "line 2 is not KEY=value");
    await bad("A=\"secretish\nB=2\n", "line 1: a quote is not closed");
    await bad("A=secretish\0\n", "NUL");
    await bad(`A=${"x".repeat(256 * 1024)}`, "256 KiB");
    await expect(setEnv(dir, { path: ".env", content: "A=1", values: { A: "2" } })).rejects.toThrow("not both");
    await expect(setEnv(dir, { path: "../.env", content: "A=1" })).rejects.toThrow("path not allowed");
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=1\n");
  });
  it("content follows the tracked and ignore rules", async () => {
    writeFileSync(join(dir, ".gitignore"), "");
    commitFile(dir, "sub/.env", "A=1\n");
    await expect(setEnv(dir, { path: "sub/.env", content: "A=2\n" })).rejects.toThrow("env_tracked");
    mkdirSync(join(dir, "svc"));
    await expect(setEnv(dir, { path: "svc/.env", content: "A=1\n" })).rejects.toThrow("env_not_ignored");
    await setEnv(dir, { path: "svc/.env", content: "A=1\n", exclude: true });
    expect(readFileSync(join(dir, "svc/.env"), "utf8")).toBe("A=1\n");
  });
  it("validateEnvContent counts lines across a multiline value", () => {
    expect(() => validateEnvContent("M='a\nb\nc'\nbad line\n")).toThrow("line 4 is not KEY=value");
    expect(() => validateEnvContent("")).not.toThrow();
    expect(() => validateEnvContent("A=1\r\n# c\r\n\r\n")).not.toThrow();
  });
  it("leaves no temp file behind", async () => {
    await setEnv(dir, { path: ".env", values: { A: "1" } });
    expect(sh(dir, "ls-files", "--others", "--ignored", "--exclude-standard")).toBe(".env");
  });
});

describe("templateEnv", () => {
  it("adds KEY= lines, skips keys already there and never copies a value", async () => {
    write(".env", "A=secret-a\nNEW=secret-new\n");
    const f = await templateEnv(dir, { path: ".env", add: ["A", "NEW", "NEW"] });
    expect(readFileSync(join(dir, ".env.example"), "utf8")).toBe("A=\nB=\nNEW=\n");
    expect(JSON.stringify(f)).not.toContain("secret");
    expect(f.keys.map((k) => [k.key, k.in_template])).toEqual([["A", true], ["B", true], ["NEW", true]]);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=secret-a\nNEW=secret-new\n");
  });
  it("removes a key's lines and leaves every other line byte-identical", async () => {
    write(".env.example", "# head\r\nA=\r\n\nB='x y'\nA=again\nC=");
    await templateEnv(dir, { path: ".env", remove: ["A"] });
    expect(readFileSync(join(dir, ".env.example"), "utf8")).toBe("# head\r\n\nB='x y'\nC=");
  });
  it("adds a key with the file's line ending", async () => {
    writeFileSync(join(dir, ".env.example"), "A=\r\nB=\r\n");
    await templateEnv(dir, { path: ".env", add: ["C"] });
    expect(readFileSync(join(dir, ".env.example"), "utf8")).toBe("A=\r\nB=\r\nC=\r\n");
    writeFileSync(join(dir, ".env"), "A=1\r\n");
    await setEnv(dir, { path: ".env", values: { N: "x" } });
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("A=1\r\nN=x\r\n");
  });
  it("creates .env.example in the .env's folder when there is no template, and nothing when only removing", async () => {
    mkdirSync(join(dir, "svc"));
    await templateEnv(dir, { path: "svc/.env", remove: ["A"] });
    expect(existsSync(join(dir, "svc/.env.example"))).toBe(false);
    const f = await templateEnv(dir, { path: "svc/.env", add: ["K"] });
    expect(readFileSync(join(dir, "svc/.env.example"), "utf8")).toBe("K=\n");
    expect(f).toMatchObject({ path: "svc/.env", template: "svc/.env.example" });
    expect(statSync(join(dir, "svc/.env.example")).mode & 0o777).toBe(0o644);
  });
  it("refuses a symlinked template, bad paths and bad keys", async () => {
    const out = tmp("oasis-env-out-");
    writeFileSync(join(out, "t"), "X=\n");
    mkdirSync(join(dir, "ln"));
    symlinkSync(join(out, "t"), join(dir, "ln/.env.example"));
    await expect(templateEnv(dir, { path: "ln/.env", add: ["Y"] })).rejects.toThrow("path not allowed");
    expect(readFileSync(join(out, "t"), "utf8")).toBe("X=\n");
    await expect(templateEnv(dir, { path: "../.env", add: ["Y"] })).rejects.toThrow("path not allowed");
    await expect(templateEnv(dir, { path: ".git/.env", add: ["Y"] })).rejects.toThrow("path not allowed");
    await expect(templateEnv(dir, { path: ".env", add: ["a b"] })).rejects.toThrow("bad env key");
  });
});

describe("summary and status", () => {
  it("counts keys across template and .env, and keys with a value", async () => {
    write(".env", "A=1\nB=\nEXTRA=x\n");
    expect(await envSummary(dir)).toEqual({ files: 1, set: 2, total: 3 });
    expect((await envFiles(dir))[0]!.keys.map((k) => k.key)).toEqual(["A", "B", "EXTRA"]);
  });
});

describe("seeding on clone", () => {
  it("copies an ignored template to .env (0600) after a fresh clone, and not when .env is not ignored or there is no template", async () => {
    const base = tmp("oasis-env-clone-");
    const gh = fakeGh(base);
    const seed = (name: string, files: Record<string, string>) => {
      const bare = makeRemote(base, name);
      const w = join(base, `${name}-w`);
      sh(base, "clone", bare, w);
      for (const [f, t] of Object.entries(files)) commitFile(w, f, t);
      sh(w, "push", "origin", "main");
      gh.remotes.set(`you/${name}`, bare);
    };
    seed("ok", { ".gitignore": ".env\n", ".env.example": "A=1\n" });
    seed("loose", { ".env.example": "A=1\n" });
    seed("bare", { ".gitignore": ".env\n" });
    const m = new WorkspaceManager(new GitHub(gh.run), join(base, "W"), base);
    const folder = m.makeFolder("w");
    const ok = await m.cloneRepo("w", folder, "you/ok");
    expect(readFileSync(join(ok.path, ".env"), "utf8")).toBe("A=1\n");
    expect(statSync(join(ok.path, ".env")).mode & 0o777).toBe(0o600);
    expect(existsSync(join((await m.cloneRepo("w", folder, "you/loose")).path, ".env"))).toBe(false);
    expect(existsSync(join((await m.cloneRepo("w", folder, "you/bare")).path, ".env"))).toBe(false);
    // An existing .env is never overwritten.
    writeFileSync(join(ok.path, ".env"), "A=mine\n");
    await seedEnvFromTemplates(ok.path);
    expect(readFileSync(join(ok.path, ".env"), "utf8")).toBe("A=mine\n");
  });
});
