import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { missingSkills, readSkills, REQUIRED_SKILLS, skillsHome, skillsReady } from "./skills.ts";

function fakeHome(skip: string[] = []): string {
  const d = mkdtempSync(join(tmpdir(), "skills-home-"));
  const write = (name: string) => {
    if (skip.includes(name)) return;
    mkdirSync(join(d, name), { recursive: true });
    writeFileSync(join(d, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} desc\n---\n\n# ${name}\n`);
  };
  for (const s of REQUIRED_SKILLS) write(s);
  write("extra");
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

  it("reads skills by their frontmatter", () => {
    process.env.OASIS_SKILLS_DIR = fakeHome();
    expect(readSkills().map((s) => s.name)).toEqual(["design-system", "extra"]);
  });

  it("is ready when required skills exist and reports what is missing", () => {
    expect(skillsReady(fakeHome())).toBe(true);
    const d = fakeHome(["design-system"]);
    expect(missingSkills(d)).toEqual(["design-system"]);
    expect(skillsReady(d)).toBe(false);
    expect(skillsReady(join(tmpdir(), "oasis-no-such-skills"))).toBe(false);
  });
});
