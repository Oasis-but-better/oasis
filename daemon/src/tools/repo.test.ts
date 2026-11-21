import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { globToRegExp, globTool, grepTool, readTool } from "./repo.ts";
import { kit, tmpDir, writeFiles, type Kit } from "./testkit.ts";

let k: Kit;
afterEach(() => k?.close());

function setup(names = ["app"]): Kit {
  k = kit(names);
  writeFiles(k.repos.app as string, {
    "src/a.ts": "const a = 1;\nconst needle = 2;\n",
    "src/b.md": "# Title\nneedle in docs\n",
    "node_modules/x/index.js": "needle hidden\n",
    "bin.dat": "ab\0cd needle",
  });
  return k;
}

describe("Read", () => {
  it("reads numbered lines with offset and limit", async () => {
    setup();
    const r = await readTool.run({ path: "src/a.ts" }, k.ctx());
    expect(r.ok).toBe(true);
    expect(r.output).toContain("    2\tconst needle = 2;");
    const part = await readTool.run({ path: "src/a.ts", offset: 2, limit: 1 }, k.ctx());
    expect(part.output).toBe("    2\tconst needle = 2;");
  });

  it("refuses traversal, absolute paths outside, and symlink escapes", async () => {
    setup();
    const outside = tmpDir("oasis-d-out-");
    writeFiles(outside, { "secret.txt": "top secret" });
    symlinkSync(join(outside, "secret.txt"), join(k.repos.app as string, "link.txt"));
    symlinkSync(outside, join(k.repos.app as string, "linkdir"));
    for (const path of ["../../../etc/passwd", "src/../../../x", join(outside, "secret.txt"), "/etc/passwd", "link.txt", "linkdir/secret.txt"]) {
      const r = await readTool.run({ path }, k.ctx());
      expect(r.ok, path).toBe(false);
      expect(r.preview, path).toMatch(/outside the workspace repos|not found/);
      expect(r.output ?? "").not.toContain("top secret");
    }
  });

  it("refuses a sibling folder that shares a repo path prefix", async () => {
    setup();
    writeFiles(`${k.repos.app}-evil`, { "x.txt": "nope" });
    const r = await readTool.run({ path: `${k.repos.app}-evil/x.txt` }, k.ctx());
    expect(r.ok).toBe(false);
    expect(r.preview).toMatch(/outside/);
  });

  it("refuses binary files, folders, bad input and unknown repos", async () => {
    setup();
    expect((await readTool.run({ path: "bin.dat" }, k.ctx())).preview).toMatch(/binary/);
    expect((await readTool.run({ path: "src" }, k.ctx())).ok).toBe(false);
    expect((await readTool.run({}, k.ctx())).ok).toBe(false);
    expect((await readTool.run({ path: "src/a.ts", repo: "nope" }, k.ctx())).preview).toMatch(/unknown repo/);
    expect((await readTool.run({ path: "a\0b" }, k.ctx())).ok).toBe(false);
  });

  it("needs repo when the workspace has several", async () => {
    setup(["app", "lib"]);
    expect((await readTool.run({ path: "src/a.ts" }, k.ctx())).preview).toMatch(/several repos/);
    expect((await readTool.run({ path: "src/a.ts", repo: "app" }, k.ctx())).ok).toBe(true);
    // A path in the other repo is in scope too.
    writeFiles(k.repos.lib as string, { "l.txt": "lib file" });
    expect((await readTool.run({ path: join(k.repos.lib as string, "l.txt"), repo: "app" }, k.ctx())).output).toContain("lib file");
  });
});

describe("Glob", () => {
  it("matches globs and skips node_modules", async () => {
    setup();
    const r = await globTool.run({ pattern: "**/*.ts" }, k.ctx());
    expect(r.output).toBe("src/a.ts");
    expect((await globTool.run({ pattern: "**/*" }, k.ctx())).output).not.toContain("node_modules");
    expect((await globTool.run({ pattern: "*.md", path: "src" }, k.ctx())).output).toBe("b.md");
  });

  it("refuses a folder outside the repo", async () => {
    setup();
    expect((await globTool.run({ pattern: "*", path: ".." }, k.ctx())).ok).toBe(false);
  });

  it("translates globs", () => {
    expect(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")).toBe(true);
    expect(globToRegExp("src/**/*.ts").test("src/c.ts")).toBe(true);
    expect(globToRegExp("*.ts").test("a/b.ts")).toBe(false);
    expect(globToRegExp("a.b").test("axb")).toBe(false);
  });
});

describe("Grep", () => {
  it("finds matches with path:line:text, skipping binaries and node_modules", async () => {
    setup();
    const r = await grepTool.run({ pattern: "needle" }, k.ctx());
    expect(r.output?.split("\n").sort()).toEqual(["src/a.ts:2:const needle = 2;", "src/b.md:2:needle in docs"]);
  });

  it("filters by glob, case, and caps results", async () => {
    setup();
    expect((await grepTool.run({ pattern: "NEEDLE", ignore_case: true, glob: "**/*.md" }, k.ctx())).output).toBe("src/b.md:2:needle in docs");
    expect((await grepTool.run({ pattern: "needle", max_results: 1 }, k.ctx())).output?.split("\n")).toHaveLength(1);
  });

  it("rejects bad regex and out-of-scope paths", async () => {
    setup();
    expect((await grepTool.run({ pattern: "(" }, k.ctx())).preview).toMatch(/bad regex/);
    expect((await grepTool.run({ pattern: "x", path: "/etc" }, k.ctx())).ok).toBe(false);
  });

  it("does not follow symlinked folders out of the repo", async () => {
    setup();
    const outside = tmpDir("oasis-d-out-");
    writeFiles(outside, { "s.txt": "needle outside" });
    symlinkSync(outside, join(k.repos.app as string, "escape"));
    const r = await grepTool.run({ pattern: "needle" }, k.ctx());
    expect(r.output).not.toContain("outside");
  });
});
