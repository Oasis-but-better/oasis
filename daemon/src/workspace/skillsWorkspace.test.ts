import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { git } from "../github/git.ts";
import { Store } from "../store/index.ts";
import { tmpRoot } from "../cli/testkit.ts";
import { ensureSkillsWorkspace } from "./skillsWorkspace.ts";

const root = tmpRoot();

describe("ensureSkillsWorkspace", () => {
  it("registers ~/skills as its own workspace once and stays idempotent", async () => {
    const dir = root.dir();
    const skillsDir = join(dir, "skills");
    mkdirSync(skillsDir, { recursive: true });
    await git(skillsDir, "init", "-b", "main");
    await git(skillsDir, "remote", "add", "origin", "https://github.com/Oasis-but-better/skills.git");

    const store = new Store({ dataDir: join(dir, "data") });
    try {
      const first = await ensureSkillsWorkspace(store, skillsDir);
      expect(first?.created).toBe(true);
      expect(first?.workspace.id).toBe("skills");
      expect(first?.workspace.name).toBe("skills");
      expect(first?.workspace.folder).toBe(skillsDir);
      expect(first?.workspace.managed).toBe(false);
      expect(first?.workspace.repos[0]?.id).toBe("Oasis-but-better/skills");

      const second = await ensureSkillsWorkspace(store, skillsDir);
      expect(second?.created).toBe(false);
      expect(second?.workspace.id).toBe("skills");
      expect(store.list("workspaces")).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("ignores missing or non-git folders and avoids id collision", async () => {
    const dir = root.dir();
    const missing = join(dir, "missing");
    const nonGit = join(dir, "plain");
    mkdirSync(nonGit, { recursive: true });

    const skillsDir = join(dir, "skills-repo");
    mkdirSync(skillsDir, { recursive: true });
    await git(skillsDir, "init", "-b", "main");

    const store = new Store({ dataDir: join(dir, "data") });
    try {
      expect(await ensureSkillsWorkspace(store, missing)).toBeUndefined();
      expect(await ensureSkillsWorkspace(store, nonGit)).toBeUndefined();

      store.upsert("workspaces", "skills", { id: "skills", name: "other", folder: "/tmp/other", repos: [], archived: false });
      const res = await ensureSkillsWorkspace(store, skillsDir);
      expect(res?.created).toBe(true);
      expect(res?.workspace.id).toBe("skills-2");
      expect(res?.workspace.repos[0]?.id).toBe("local/skills-repo");
    } finally {
      store.close();
    }
  });
});
