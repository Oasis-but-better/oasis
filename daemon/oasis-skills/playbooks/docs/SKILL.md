---
name: docs
description: Write or fix documentation only. READMEs, specs, CONTEXT.md file maps, code comments.
oasis:
  kind: playbook
  pr: true
  branch: docs/
  model_tier: small
---

# Docs

1. Change only documentation files and comments.
2. Check every fact against the code: names, paths, commands, flags. Run a command before you document it.
3. Short sentences, one idea each. Follow the repo's own writing rules when it has them.
4. Keep links working: check each relative link you add or move.
5. Run the check command if the repo has one.

## Stop

Stop when the brief's pages are correct. A code defect you find is a separate task: report it.
