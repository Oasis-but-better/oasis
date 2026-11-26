---
name: hotfix
description: The smallest safe fix for an urgent defect, on the base branch the brief names. No refactoring.
oasis:
  kind: playbook
  pr: true
  branch: hotfix/
  model_tier: mid
---

# Hotfix

1. Work only on the base branch the brief names.
2. Reproduce the defect, or show from the code why it happens.
3. Make the smallest change that removes it. No renames, no cleanup, no new dependencies.
4. Add a test when the code can be tested in a few lines; otherwise explain in the PR body how you checked the fix.
5. Run the check command.
6. In `.oasis-pr/body.md`, add a "Risk" line (what else this code path touches) and a "Rollback" line (how to undo it).

## Stop

Stop as soon as the fix is verified. A larger cleanup is a separate task: name it in the PR body.
