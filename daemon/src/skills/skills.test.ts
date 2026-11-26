import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { missingSkills, oasisNote, playbookIds, readSkills, REQUIRED_PLAYBOOKS, skillsHome, skillsReady } from "./skills.ts";

/** A temp shared home with the eight playbooks and the lead's rules, as agent-kit installs them. */
function fakeHome(skip: string[] = []): string {
  const d = mkdtempSync(join(tmpdir(), "skills-home-"));
  const write = (name: string, fm: string) => {
    if (skip.includes(name)) return;
    mkdirSync(join(d, name), { recursive: true });
    writeFileSync(join(d, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n${fm}---\n\n# ${name}\n`);
  };
  for (const p of REQUIRED_PLAYBOOKS) {
    write(p, `oasis:\n  kind: playbook\n  pr: ${p !== "investigate" && p !== "review"}\n  model_tier: mid\n`);
  }
  write("lead", "");
  return d;
}

let was: string | undefined;
beforeEach(() => {
  was = process.env.OASIS_SKILLS_DIR;
});
afterEach(() => {
  if (was === undefined) delete process.env.OASIS_SKILLS_DIR;
  else process.env.OASIS_SKILLS_DIR = was;
});

describe("the shared skills home", () => {
  it("defaults to ~/.agents/skills under the user home and follows OASIS_SKILLS_DIR", () => {
    delete process.env.OASIS_SKILLS_DIR;
    expect(skillsHome()).toMatch(/\.agents\/skills$/);
    process.env.OASIS_SKILLS_DIR = "/tmp/x-skills";
    expect(skillsHome()).toBe("/tmp/x-skills");
  });

  it("reads playbooks by their frontmatter and the rest as skills", () => {
    process.env.OASIS_SKILLS_DIR = fakeHome();
    expect(playbookIds()).toEqual([...REQUIRED_PLAYBOOKS]);
    expect(readSkills().find((s) => s.name === "lead")).toMatchObject({ kind: "skill" });
    expect(readSkills().filter((s) => s.kind === "playbook" && !s.pr).map((s) => s.name)).toEqual(["investigate", "review"]);
  });

  it("is ready with every playbook and the lead; missing names what lacks", () => {
    expect(skillsReady(fakeHome())).toBe(true);
    const d = fakeHome(["hotfix", "lead"]);
    expect(missingSkills(d)).toEqual(["hotfix", "lead"]);
    expect(skillsReady(d)).toBe(false);
    expect(skillsReady(join(tmpdir(), "oasis-no-such-skills"))).toBe(false);
  });

  it("lists the standard playbooks when the home has none", () => {
    process.env.OASIS_SKILLS_DIR = join(tmpdir(), "oasis-no-such-skills");
    expect(playbookIds()).toEqual([...REQUIRED_PLAYBOOKS]);
  });
});

describe("oasisNote", () => {
  it("points a worker at its playbook and the lead at its rules", () => {
    expect(oasisNote({ playbook: "bugfix" })).toContain("~/.agents/skills/bugfix/SKILL.md");
    expect(oasisNote({ lead: true })).toContain("~/.agents/skills/lead/SKILL.md");
  });
});

describe("every agent may read the skills", () => {
  it("the lead's path scope and command check accept the skills home and nothing else in the home", async () => {
    const { scopedPath } = await import("../tools/scope.ts");
    const { checkChain } = await import("../tools/bash.ts");
    const home = mkdtempSync(join(tmpdir(), "oasis-home-"));
    const repo = mkdtempSync(join(tmpdir(), "oasis-repo-"));
    writeFileSync(join(home, "secret.txt"), "x");
    process.env.OASIS_SKILLS_DIR = fakeHome();
    const was2 = process.env.OASIS_USER_HOME;
    process.env.OASIS_USER_HOME = home;
    try {
      const repos = [{ id: "r", name: "r", path: repo, check: "" }] as never;
      expect(scopedPath(repos, repo, "~/.agents/skills/lead/SKILL.md")).toMatch(/lead\/SKILL\.md$/);
      expect(() => scopedPath(repos, repo, "~/secret.txt")).toThrow(/outside/);
      expect(() => checkChain("cat ~/.agents/skills/lead/SKILL.md", { repos, cwd: repo })).not.toThrow();
      expect(() => checkChain("cat ~/secret.txt", { repos, cwd: repo })).toThrow();
    } finally {
      if (was2 === undefined) delete process.env.OASIS_USER_HOME;
      else process.env.OASIS_USER_HOME = was2;
    }
  });
});
