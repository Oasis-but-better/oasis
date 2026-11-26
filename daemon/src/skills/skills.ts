// Oasis owns no skills. The skills and playbooks live in the agent-kit repo (https://github.com/Oasis-but-better/agent-kit),
// whose install.sh links them into the shared home `~/.agents/skills/<name>/SKILL.md` (daemon/playbooks.md).
// Agents get one note that points there and read the skills they need themselves.

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

/** The path agents are told, written with `~` so the note is the same on every Mac. */
export const SKILLS_PATH = "~/.agents/skills";

/** The playbooks Oasis needs in the shared home, and the lead's own rules. */
export const REQUIRED_PLAYBOOKS = ["bugfix", "chore", "docs", "feature", "hotfix", "investigate", "refactor", "review"] as const;
export const REQUIRED_SKILLS = ["lead"] as const;

/** Setup guidance when the shared home lacks them. */
export const SKILLS_SETUP_HINT = "Run: git clone https://github.com/Oasis-but-better/agent-kit.git ~/agent-kit && ~/agent-kit/install.sh";

/** The shared skills home: env `OASIS_SKILLS_DIR`, else `~/.agents/skills` (home from `OASIS_USER_HOME`, for tests). */
export const skillsHome = (): string =>
  process.env.OASIS_SKILLS_DIR || join(process.env.OASIS_USER_HOME ?? homedir(), ".agents", "skills");

export interface Skill {
  name: string;
  description: string;
  kind: "playbook" | "skill";
  pr?: boolean;
  branch?: string;
  model_tier?: "small" | "mid" | "large";
}

/** Reads every `<home>/<name>/SKILL.md` frontmatter. A playbook has `oasis.kind: playbook`. Folders without a SKILL.md are skipped. */
export function readSkills(dir = skillsHome()): Skill[] {
  const out: Skill[] = [];
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    const file = join(dir, name, "SKILL.md");
    if (!existsSync(file)) continue;
    const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, "utf8"));
    let fm: { name?: string; description?: string; oasis?: { kind?: string; pr?: boolean; branch?: string; model_tier?: Skill["model_tier"] } };
    try {
      fm = (m ? parse(m[1]!) : {}) as typeof fm;
    } catch {
      continue;
    }
    if (!fm?.name || !fm.description) continue;
    const playbook = fm.oasis?.kind === "playbook";
    out.push({
      name, description: String(fm.description).trim(), kind: playbook ? "playbook" : "skill",
      ...(playbook ? { pr: fm.oasis?.pr !== false, ...(fm.oasis?.branch ? { branch: fm.oasis.branch } : {}), ...(fm.oasis?.model_tier ? { model_tier: fm.oasis.model_tier } : {}) } : {}),
    });
  }
  return out;
}

/** The playbook ids in the shared home; the standard eight when it holds none (the schema needs a list). */
export const playbookIds = (dir = skillsHome()): string[] => {
  const ids = readSkills(dir).filter((s) => s.kind === "playbook").map((s) => s.name);
  return ids.length ? ids : [...REQUIRED_PLAYBOOKS];
};

/** What the shared home lacks of what Oasis needs: the playbooks and the lead's rules. Empty = ready. */
export function missingSkills(dir = skillsHome()): string[] {
  return [...REQUIRED_PLAYBOOKS, ...REQUIRED_SKILLS].filter((n) => !existsSync(join(dir, n, "SKILL.md")));
}

/** Whether the shared home has every playbook Oasis needs and the lead's rules. */
export const skillsReady = (dir = skillsHome()): boolean => missingSkills(dir).length === 0;

/**
 * The note every agent Oasis starts gets (daemon/playbooks.md, "Injection"). A worker's names its playbook; the
 * lead's names its own rules. Nothing else is put in a prompt.
 */
export function oasisNote(o: { playbook: string } | { lead: true }): string {
  const own = "lead" in o
    ? `Your rules: ${SKILLS_PATH}/lead/SKILL.md. Read it at the start of the session.`
    : `Your playbook: ${SKILLS_PATH}/${o.playbook}/SKILL.md. Read it before you start.`;
  return [
    `You are an Oasis agent. Skills are in ${SKILLS_PATH} (read-only), one folder per skill with a SKILL.md.`,
    "Read only the skills your work needs.",
    own,
  ].join("\n");
}
