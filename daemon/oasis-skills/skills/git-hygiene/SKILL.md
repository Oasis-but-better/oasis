---
name: git-hygiene
description: Keep a task branch clean. Focused changes, clear commits, rebased on the base branch.
---

# Git hygiene

- Change only what the task needs. No drive-by formatting or renames.
- Commit in logical steps with messages that say what and why.
- Never commit secrets, build output or `.oasis-pr/`.
- To catch up with the base: `git fetch origin && git rebase origin/<base>`. Resolve conflicts, keep both sides' intent, run the check again.
- Do not push and do not force-push: Oasis pushes.
