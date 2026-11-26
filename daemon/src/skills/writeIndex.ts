// `npm run skills:index`: rewrites oasis-skills/INDEX.md from the SKILL.md frontmatter.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_DIR, readSkills, renderIndex } from "./skills.ts";

writeFileSync(join(PACKAGE_DIR, "INDEX.md"), renderIndex(readSkills()));
