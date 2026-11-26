---
name: pr
description: Write the PR description in .oasis-pr/body.md. Oasis opens and updates the PR from it.
---

# PR description

Write `.oasis-pr/body.md` in the worktree. Oasis opens or updates the PR from it. Do not run `gh pr create` or `gh pr edit` yourself, and do not push.

Sections, in this order:

```markdown
## Summary
What changed, in two or three sentences.

## Why
The problem or goal.

## Changes
- One line per notable change.

## Acceptance criteria
- [x] 1. <criterion> — how you verified it
- [ ] 2. <criterion> — what is missing

## Evidence
Test names and output, screenshots.

## Test plan
How a reviewer can check it.
```

- Keep the brief's numbers in the criteria list. Tick only what you verified.
- A hotfix adds "Risk" and "Rollback" lines.
- `.oasis-pr/` is never committed.
