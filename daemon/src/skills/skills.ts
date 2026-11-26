// Agent skills and design tokens live in https://github.com/Oasis-but-better/agent-kit,
// linked into `~/.agents/skills/<name>/SKILL.md`.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

export const SKILLS_PATH = "~/.agents/skills";
export const REQUIRED_SKILLS = ["design-system"] as const;
export const SKILLS_SETUP_HINT = "Run: git clone https://github.com/Oasis-but-better/agent-kit.git ~/agent-kit && ~/agent-kit/install.sh";

export const skillsHome = (): string =>
  process.env.OASIS_SKILLS_DIR || join(process.env.OASIS_USER_HOME ?? homedir(), ".agents", "skills");

export interface Skill {
  name: string;
  description: string;
}

export function readSkills(dir = skillsHome()): Skill[] {
  const out: Skill[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, "utf8"));
    let fm: { name?: string; description?: string };
    try {
      fm = (m ? parse(m[1]!) : {}) as typeof fm;
    } catch {
      continue;
    }
    if (!fm?.name || !fm.description) continue;
    out.push({ name, description: String(fm.description).trim() });
  }
  return out;
}

export function missingSkills(dir = skillsHome()): string[] {
  return REQUIRED_SKILLS.filter((n) => !existsSync(join(dir, n, "SKILL.md")));
}

export const skillsReady = (dir = skillsHome()): boolean => missingSkills(dir).length === 0;
