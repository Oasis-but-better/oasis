# Oasis skills

Generated from each SKILL.md's frontmatter (`npm run skills:index` in daemon/). Read only the skills your work needs.

## Playbooks

One per task type. A worker follows the one its task names.

| Playbook | PR | Worker size | When |
|---|---|---|---|
| `playbooks/bugfix/SKILL.md` | yes | small | Fix a reported defect. Reproduce it, add a test that fails, fix it, show the test passes. |
| `playbooks/chore/SKILL.md` | yes | small | Routine maintenance with no change in behavior. Cleanup, dependency bumps, config, build scripts. |
| `playbooks/docs/SKILL.md` | yes | small | Write or fix documentation only. READMEs, specs, CONTEXT.md file maps, code comments. |
| `playbooks/feature/SKILL.md` | yes | mid | Build new behavior from a brief. Plan, implement, test, refresh docs, write the PR body. |
| `playbooks/hotfix/SKILL.md` | yes | mid | The smallest safe fix for an urgent defect, on the base branch the brief names. No refactoring. |
| `playbooks/investigate/SKILL.md` | no | mid | Answer a question about the code or a failure. Read and run, change nothing, report findings. |
| `playbooks/refactor/SKILL.md` | yes | mid | Change the structure of code while keeping its behavior. Tests stay and pass. |
| `playbooks/review/SKILL.md` | no | large | Review a pull request for correctness, safety and fit with the brief. Post line comments; change nothing. |

## Skills

- `skills/brief/SKILL.md`: The format of a worker brief. The lead writes it; the worker reads it.
- `skills/context-freshness/SKILL.md`: Keep CONTEXT.md file maps current when files are added, moved or removed.
- `skills/debugging/SKILL.md`: Find the cause of a failure methodically before changing code.
- `skills/evidence/SKILL.md`: What proof to give for each acceptance criterion, and how to collect it.
- `skills/git-hygiene/SKILL.md`: Keep a task branch clean. Focused changes, clear commits, rebased on the base branch.
- `skills/handoff/SKILL.md`: Pass a task to another agent without losing context, for example when a plan limit stops the current one.
- `skills/lead/SKILL.md`: Rules for the Oasis workspace agent. Judge requests, pick playbooks, brief workers, review their work.
- `skills/pr/SKILL.md`: Write the PR description in .oasis-pr/body.md. Oasis opens and updates the PR from it.
- `skills/xcode/SKILL.md`: Build, test and run Apple apps with Xcode's command-line tools on any Mac. iOS, iPadOS, watchOS, tvOS, visionOS and macOS; simulators and real devices; screenshots, video and logs for evidence.
