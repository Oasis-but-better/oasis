---
name: feature
description: Build new behavior from a brief. Plan, implement, test, refresh docs, write the PR body.
oasis:
  kind: playbook
  pr: true
  branch: feat/
  model_tier: mid
---

# Feature

1. Read the brief. List its numbered criteria. If a criterion is unclear, ask through Oasis before you write code.
2. Read the code the brief names and the repo's own rules (AGENTS.md, CLAUDE.md, CONTEXT.md). Match the existing style.
3. Plan the smallest change that meets every criterion. Touch nothing outside the brief.
4. Implement. Add or update tests for each new behavior.
5. Run the check command. Fix every failure before you go on.
6. When the change adds, moves or removes files under a folder with a CONTEXT.md, refresh it (skill `context-freshness`). When it changes a documented contract, update that doc in the same change.
7. Collect evidence per criterion (skill `evidence`). For UI, take a simulator or browser screenshot.
8. Write `.oasis-pr/body.md` (skill `pr`).

## Stop

Stop when every criterion is done and verified. Stop early and say why when you are blocked, or when the work needs something outside the brief: report it and do not expand the task.
