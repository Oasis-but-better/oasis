import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureSkillsLink, oasisNote, PACKAGE_DIR, playbookIds, readSkills, renderIndex, skillsHome, skillsLinked } from "./skills.ts";

describe("the skills package", () => {
  it("INDEX.md is current (run npm run skills:index)", () => {
    expect(readFileSync(join(PACKAGE_DIR, "INDEX.md"), "utf8")).toBe(renderIndex(readSkills()));
  });

  it("has the eight playbooks, each with a worker size, and the lead's rules", () => {
    expect(playbookIds()).toEqual(["bugfix", "chore", "docs", "feature", "hotfix", "investigate", "refactor", "review"]);
    for (const s of readSkills().filter((x) => x.kind === "playbook")) expect(s.model_tier).toMatch(/^(small|mid|large)$/);
    expect(readSkills().find((s) => s.path === "skills/lead")).toBeDefined();
    expect(readSkills().filter((s) => !s.pr && s.kind === "playbook").map((s) => s.name)).toEqual(["investigate", "review"]);
  });

  it("names no path outside the package and no user", () => {
    for (const s of readSkills()) {
      const text = readFileSync(join(PACKAGE_DIR, s.path, "SKILL.md"), "utf8");
      expect(text).not.toMatch(/\/Users\/|~\/\.claude|~\/\.agents|~\/\.gemini/);
    }
  });
});

describe("ensureSkillsLink", () => {
  const pkg = () => {
    const d = mkdtempSync(join(tmpdir(), "oasis-pkg-"));
    writeFileSync(join(d, "INDEX.md"), "# x\n");
    return d;
  };

  it("links ~/.oasis/skills, repoints it to a new build, and is a no-op when current", () => {
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    const a = pkg();
    const b = pkg();
    expect(skillsLinked(home)).toBe(false);
    expect(ensureSkillsLink(home, a).ok).toBe(true);
    expect(readlinkSync(skillsHome(home))).toBe(a);
    expect(ensureSkillsLink(home, a).message).toBe("linked");
    ensureSkillsLink(home, b);
    expect(readlinkSync(skillsHome(home))).toBe(b);
    expect(skillsLinked(home)).toBe(true);
  });

  it("leaves a real folder alone and refuses a target with no INDEX.md", () => {
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    mkdirSync(skillsHome(home), { recursive: true });
    expect(ensureSkillsLink(home, pkg())).toMatchObject({ ok: false });
    expect(ensureSkillsLink(mkdtempSync(join(tmpdir(), "oasis-home-")), mkdtempSync(join(tmpdir(), "empty-")))).toMatchObject({ ok: false });
  });
});

describe("oasisNote", () => {
  it("points a worker at its playbook and the lead at its rules", () => {
    expect(oasisNote({ playbook: "bugfix" })).toContain("~/.oasis/skills/playbooks/bugfix/SKILL.md");
    expect(oasisNote({ lead: true })).toContain("~/.oasis/skills/skills/lead/SKILL.md");
    expect(oasisNote({ lead: true })).toContain("~/.oasis/skills/INDEX.md");
  });
});

describe("every agent may read the skills", () => {
  it("the lead's path scope and command check accept ~/.oasis/skills and nothing else in the home", async () => {
    const { scopedPath } = await import("../tools/scope.ts");
    const { checkChain } = await import("../tools/bash.ts");
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    const repo = mkdtempSync(join(tmpdir(), "oasis-repo-"));
    writeFileSync(join(home, "secret.txt"), "x");
    const pkg = mkdtempSync(join(tmpdir(), "oasis-pkg-"));
    writeFileSync(join(pkg, "INDEX.md"), "# x\n");
    ensureSkillsLink(home, pkg);
    const was = process.env.OASIS_USER_HOME;
    process.env.OASIS_USER_HOME = home;
    try {
      const repos = [{ id: "r", name: "r", path: repo, check: "" }] as never;
      expect(scopedPath(repos, repo, "~/.oasis/skills/INDEX.md")).toMatch(/INDEX\.md$/);
      expect(() => scopedPath(repos, repo, "~/secret.txt")).toThrow(/outside/);
      expect(() => checkChain("cat ~/.oasis/skills/INDEX.md", { repos, cwd: repo })).not.toThrow();
      expect(() => checkChain("cat ~/secret.txt", { repos, cwd: repo })).toThrow();
    } finally {
      if (was === undefined) delete process.env.OASIS_USER_HOME;
      else process.env.OASIS_USER_HOME = was;
    }
  });
});
