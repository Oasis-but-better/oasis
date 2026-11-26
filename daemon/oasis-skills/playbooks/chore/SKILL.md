---
name: chore
description: Routine maintenance with no change in behavior. Cleanup, dependency bumps, config, build scripts.
oasis:
  kind: playbook
  pr: true
  branch: chore/
  model_tier: small
---

# Chore

1. Do only the maintenance the brief names.
2. Behavior must not change: no public API change, no change in what users see.
3. For a dependency bump, read its changelog for breaking changes and say what you found.
4. Remove only code that your change makes unused.
5. Run the check command.
6. In `.oasis-pr/body.md`, list what changed and why behavior stays the same.

## Stop

Stop when the brief's items are done and the check passes. A behavior change you find needed is a separate task: report it.
