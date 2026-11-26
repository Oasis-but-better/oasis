// The Oasis skills package (daemon/playbooks.md): `daemon/oasis-skills/`, shipped in every app slot and linked at
// `~/.oasis/skills`. Agents get one note that points at it and read the skills they need themselves.

import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

/** The package in this build: `daemon/oasis-skills`, the same from `src/skills/` and `dist/skills/`. */
export const PACKAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "oasis-skills");

/** Where every agent is told to look. A symlink to the live build's package. */
export const skillsHome = (userHome: string): string => join(userHome, ".oasis", "skills");
/** The path agents are told, written with `~` so the note is the same on every Mac. */
export const SKILLS_PATH = "~/.oasis/skills";

export interface Skill {
  /** `playbooks/bugfix` or `skills/pr`: the folder under the package. */
  path: string;
  name: string;
  description: string;
  kind: "playbook" | "skill";
  pr?: boolean;
  branch?: string;
  model_tier?: "small" | "mid" | "large";
}

/** Reads every `<group>/<name>/SKILL.md` frontmatter. A file without `name` and `description` is an error. */
export function readSkills(dir = PACKAGE_DIR): Skill[] {
  const out: Skill[] = [];
  for (const group of ["playbooks", "skills"] as const) {
    const root = join(dir, group);
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort()) {
      const file = join(root, name, "SKILL.md");
      if (!existsSync(file)) continue;
      const m = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(file, "utf8"));
      const fm = (m ? parse(m[1]!) : {}) as { name?: string; description?: string; oasis?: { kind?: string; pr?: boolean; branch?: string; model_tier?: Skill["model_tier"] } };
      if (!fm.name || !fm.description) throw new Error(`${group}/${name}/SKILL.md needs name and description`);
      if (fm.name !== name) throw new Error(`${group}/${name}/SKILL.md: name "${fm.name}" is not the folder name`);
      const playbook = group === "playbooks";
      out.push({
        path: `${group}/${name}`, name, description: fm.description.trim(), kind: playbook ? "playbook" : "skill",
        ...(playbook ? { pr: fm.oasis?.pr !== false, ...(fm.oasis?.branch ? { branch: fm.oasis.branch } : {}), ...(fm.oasis?.model_tier ? { model_tier: fm.oasis.model_tier } : {}) } : {}),
      });
    }
  }
  return out;
}

/** The playbook ids in the package. */
export const playbookIds = (dir = PACKAGE_DIR): string[] => readSkills(dir).filter((s) => s.kind === "playbook").map((s) => s.name);

/** `INDEX.md`: one line per skill, so an agent reads one file to choose. Regenerate with `npm run skills:index`. */
export function renderIndex(skills: readonly Skill[]): string {
  const line = (s: Skill) => `- \`${s.path}/SKILL.md\`: ${s.description}`;
  const pb = skills.filter((s) => s.kind === "playbook");
  return [
    "# Oasis skills",
    "",
    "Generated from each SKILL.md's frontmatter (`npm run skills:index` in daemon/). Read only the skills your work needs.",
    "",
    "## Playbooks",
    "",
    "One per task type. A worker follows the one its task names.",
    "",
    "| Playbook | PR | Worker size | When |",
    "|---|---|---|---|",
    ...pb.map((s) => `| \`${s.path}/SKILL.md\` | ${s.pr ? "yes" : "no"} | ${s.model_tier ?? "mid"} | ${s.description} |`),
    "",
    "## Skills",
    "",
    ...skills.filter((s) => s.kind === "skill").map(line),
    "",
  ].join("\n");
}

/**
 * Makes `~/.oasis/skills` point at `target` (the running build's package). Only a symlink is replaced; a real folder
 * there is left alone and reported. Returns what it did.
 */
export function ensureSkillsLink(userHome: string, target = PACKAGE_DIR): { ok: boolean; message: string } {
  const link = skillsHome(userHome);
  if (!existsSync(join(target, "INDEX.md"))) return { ok: false, message: `no skills package at ${target}` };
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(link);
  } catch {
    st = undefined;
  }
  if (st && !st.isSymbolicLink()) return { ok: false, message: `${link} exists and is not a link; left alone` };
  if (st && readlinkSync(link) === target) return { ok: true, message: "linked" };
  mkdirSync(dirname(link), { recursive: true });
  if (st) rmSync(link);
  symlinkSync(target, link);
  return { ok: true, message: `linked to ${target}` };
}

/** Whether `~/.oasis/skills` resolves to a package with an INDEX.md. */
export function skillsLinked(userHome: string): boolean {
  return existsSync(join(skillsHome(userHome), "INDEX.md"));
}

/**
 * The note every agent Oasis starts gets (daemon/playbooks.md, "Injection"). A worker's names its playbook; the
 * lead's names its own rules. Nothing else from the package is put in a prompt.
 */
export function oasisNote(o: { playbook: string } | { lead: true }): string {
  const own = "lead" in o
    ? `Your rules: ${SKILLS_PATH}/skills/lead/SKILL.md. Read it at the start of the session.`
    : `Your playbook: ${SKILLS_PATH}/playbooks/${o.playbook}/SKILL.md. Read it before you start.`;
  return [
    `You are an Oasis agent. Oasis skills are in ${SKILLS_PATH} (read-only).`,
    `Read ${SKILLS_PATH}/INDEX.md, then read only the skills your work needs.`,
    own,
  ].join("\n");
}
