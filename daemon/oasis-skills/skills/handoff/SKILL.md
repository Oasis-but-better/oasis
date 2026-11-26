---
name: handoff
description: Pass a task to another agent without losing context, for example when a plan limit stops the current one.
---

# Handoff

Write a handoff that a fresh agent can act on without reading the old session:

- **Brief:** the original goal and numbered criteria, unchanged.
- **Done:** each finished step, one line, with how it was verified.
- **State:** the branch, `git diff <base>...HEAD --stat`, and anything uncommitted.
- **Next:** the remaining steps in order. Step 1 is one concrete action.
- **Keep verbatim:** commands, file paths, error messages and the user's exact words.
- **Do not repeat:** approaches that failed, and why.
