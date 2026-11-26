import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Workspace } from "../contract/index.ts";
import { fixedClock } from "../core/clock.ts";
import { GitHub } from "../github/gh.ts";
import { RepoReader } from "../github/overview.ts";
import { commitFile, harness, sh, tmp, type Harness } from "../github/testkit.ts";
import { FileReader, FS_CHUNK, parseStatusZ } from "./files.ts";

let base: string;
let repo: string;
let h: Harness;
let files: FileReader;

beforeEach(() => {
  base = tmp();
  h = harness();
  repo = join(base, "ws", "app");
  mkdirSync(repo, { recursive: true });
  sh(repo, "init", "-q", "-b", "main");
  commitFile(repo, "README.md", "hi\n");
  commitFile(repo, "src/a.ts", "export const a = 1;\n");
  writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "new.txt"), "x");
  writeFileSync(join(repo, ".env"), "SECRET=1");
  writeFileSync(join(base, "ws", "notes.md"), "notes");
  const ws: Workspace = {
    id: "w", name: "W", folder: join(base, "ws"), archived: false,
    repos: [{ id: "you/app", workspace: "w", path: repo, check: null, default_branch: "main" }],
  };
  h.store.upsert("workspaces", "w", ws, "w");
  files = new FileReader({ store: h.store, clock: fixedClock(), userHome: base });
});
afterEach(() => h.close());

describe("fs.list", () => {
  it("lists folders first, marks the repo, hides dotfiles unless asked", async () => {
    const root = await files.list({ workspace: "w", path: "" });
    expect(root.entries.map((e) => e.name)).toEqual(["app", "notes.md"]);
    expect(root.entries[0]).toMatchObject({ kind: "dir", repo: "you/app", git: "modified" });
    expect(root.repo).toBeUndefined();
    const app = await files.list({ workspace: "w", path: "app" });
    expect(app.repo).toBe("you/app");
    expect(app.entries.map((e) => [e.name, e.git])).toEqual([["src", "modified"], ["new.txt", "untracked"], ["README.md", undefined]]);
    expect((await files.list({ workspace: "w", path: "app", hidden: true })).entries.map((e) => e.name)).toContain(".env");
    expect((await files.list({ workspace: "w", path: "app", hidden: true })).entries.map((e) => e.name)).not.toContain(".git");
  });

  it("refuses paths outside the folder, into .git, or through a symlink that leaves it", async () => {
    await expect(files.list({ workspace: "w", path: "../" })).rejects.toThrow(/not allowed/);
    await expect(files.list({ workspace: "w", path: "app/.git" })).rejects.toThrow(/not allowed/);
    await expect(files.list({ workspace: "w", path: "/etc" })).rejects.toThrow(/not allowed/);
    symlinkSync(base, join(base, "ws", "out"));
    await expect(files.list({ workspace: "w", path: "out" })).rejects.toThrow(/not allowed/);
  });
});

describe("fs.read", () => {
  it("reads a file in chunks", async () => {
    writeFileSync(join(base, "ws", "big.bin"), Buffer.alloc(FS_CHUNK + 10, 7));
    const first = await files.read({ workspace: "w", path: "big.bin" });
    expect(first).toMatchObject({ size: FS_CHUNK + 10, offset: 0, next_offset: FS_CHUNK });
    const last = await files.read({ workspace: "w", path: "big.bin", offset: FS_CHUNK });
    expect(Buffer.from(last.data, "base64").length).toBe(10);
    expect(last.next_offset).toBeUndefined();
    expect(Buffer.from((await files.read({ workspace: "w", path: "notes.md" })).data, "base64").toString()).toBe("notes");
    await expect(files.read({ workspace: "w", path: "app" })).rejects.toThrow(/not a file/);
  });
});

describe("parseStatusZ", () => {
  it("maps each record kind", () => {
    const m = parseStatusZ(["1 .M N... 1 1 1 a b src/a b.ts", "1 A. N... 0 1 1 0 b n.ts", "2 R. N... 1 1 1 a b R100 to.ts", "from.ts", "? u.txt", ""].join("\0"));
    expect(Object.fromEntries(m)).toEqual({ "src/a b.ts": "modified", "n.ts": "added", "to.ts": "renamed", "u.txt": "untracked" });
  });
});

describe("fs.browse", () => {
  it("lists folders on the Mac with repo badges and parent", async () => {
    const empty = join(base, "notes-dir");
    mkdirSync(empty, { recursive: true });
    const dir = await files.browse(base);
    expect(dir.path).toContain(base.split("/").pop()!);
    expect(dir.entries.map((e) => e.name)).toEqual(["notes-dir", "ws"]);
    const inside = await files.browse("~/ws");
    expect(inside.entries).toEqual([expect.objectContaining({ name: "app", is_repo: true, has_remote: false })]);
  });
});

describe("repo.graph and repo.commit", () => {
  it("returns every branch with parents and refs, and one commit's files", async () => {
    sh(repo, "checkout", "-q", "-b", "feat");
    commitFile(repo, "f.ts", "f\n", "feat work");
    sh(repo, "checkout", "-q", "main");
    commitFile(repo, "m.ts", "m\n", "main work");
    sh(repo, "merge", "-q", "--no-ff", "-m", "Merge feat", "feat");
    const reader = new RepoReader({ store: h.store, gh: new GitHub(async () => ({ stdout: "", stderr: "" })), clock: fixedClock() });
    const g = await reader.graph({ workspace: "w", repo: "you/app" });
    expect(g.head).toBe("main");
    expect(g.commits[0]).toMatchObject({ subject: "Merge feat", refs: ["HEAD -> main"] });
    expect(g.commits[0]?.parents).toHaveLength(2);
    expect(g.commits.map((c) => c.subject)).toEqual(expect.arrayContaining(["feat work", "main work", "edit README.md"]));
    expect(g.commits.find((c) => c.subject === "feat work")?.refs).toEqual(["feat"]);
    expect(g.next_cursor).toBeUndefined();
    const sha = g.commits.find((c) => c.subject === "feat work")!.sha;
    const c = await reader.commit({ workspace: "w", repo: "you/app", sha });
    expect(c).toMatchObject({ message: "feat work", parents: [expect.any(String)] });
    expect(c.files.map((f) => [f.path, f.added])).toEqual([["f.ts", 1]]);
    await expect(reader.commit({ workspace: "w", repo: "you/app", sha: "HEAD; rm" })).rejects.toThrow(/not a commit/);
  });
});
