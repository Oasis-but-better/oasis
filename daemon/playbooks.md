# Playbooks and the shared skills home

Status: build steps 1 and 2 are built (2026-11-25), except the "playbook not read" reminder; steps 3 to 5 are spec. Tested first on Claude Code and Antigravity (see [workers.md](workers.md), "Turned-off vendors"). The delivery below needs no vendor skill feature, so a vendor added later needs no extra work for skills.

## Goal

One chat per workspace. The lead is one long-lived thread with a high-judgment model. It reads the request, picks the task type, writes the brief, picks a worker model, and judges the result. Workers are smaller models in their own vendor sessions. Oasis ships a full set of skills: playbooks (one per task type) and helper skills. Every agent Oasis starts is told where the skills are and loads what it needs. The daemon checks only mechanical facts, as GitHub does on a PR; the lead checks whether the work does what was asked.

## Roles

| Role | Decides | Checked by |
|---|---|---|
| Lead (main thread) | What to do, which playbook, the brief and its criteria, the worker model, whether the result meets the criteria | The user |
| Worker | How to do one task, following its playbook | The daemon (mechanical) and the lead (judgment) |
| Daemon | Nothing about meaning. It runs, logs and checks facts | Tests |

## Setup on any machine

Oasis ships no skills. They live in the portable agent-kit repo (`https://github.com/Oasis-but-better/agent-kit`: `skills/<name>/SKILL.md` and `playbooks/<name>/SKILL.md`). Its `install.sh` links every one into the shared home `~/.agents/skills`, then into each agent's own skill folder. On a new Mac the user:

1. Clones the repo and runs `./install.sh`, then `oasis setup` (as today).
2. Runs `git clone https://github.com/Oasis-but-better/agent-kit.git ~/agent-kit && ~/agent-kit/install.sh`.
3. Installs and signs in to the vendor CLIs: `claude` and `agy`. Both stay vanilla: Oasis writes nothing into their config.

Then everything is automatic:

- The daemon reads skills from the shared home: `~/.agents/skills`, or the folder in env `OASIS_SKILLS_DIR` (`skillsHome()` in `src/skills/skills.ts`). A playbook is found by name: `<home>/<name>/SKILL.md`. Oasis never writes there.
- The readiness check `skills` is `ok` when the shared home has the eight playbooks and `lead`; otherwise `fail`, with the hint to clone agent-kit and run its `install.sh`. `oasis setup` and the daemon start log the same.

## The skills

The shared home is flat, one folder per skill:

```
~/.agents/skills/
  feature, bugfix, hotfix, chore, refactor, docs, investigate, review   playbooks (oasis.kind: playbook)
  brief, evidence, pr, xcode, handoff, context-freshness, git-hygiene, debugging, ...   skills
  lead                                                                   the lead's own rules
```

Each `SKILL.md` has `name` and `description` frontmatter in the common `SKILL.md` format, so the files also work in any tool that reads that format. Playbooks add a few keys the daemon reads:

```yaml
name: bugfix
description: Fix a reported defect. Reproduce it, add a test that fails, then fix it.
oasis:
  kind: playbook
  pr: true                 # investigate and review: false
  branch: fix/             # branch prefix
  model_tier: small        # small | mid | large: the lead's default worker size
```

The daemon lists playbooks by `oasis.kind: playbook`. There is no `INDEX.md`; each agent reads the folder it needs.

### Playbooks

| Playbook | Steps | PR |
|---|---|---|
| `feature` | read the brief → plan → implement → tests → docs refresh → PR body | yes |
| `bugfix` | reproduce → failing test → fix → test passes → PR body | yes |
| `hotfix` | smallest fix on the base the lead names; no refactor | yes |
| `chore` | cleanup, dependencies, config; no behavior change | yes |
| `refactor` | structure changes, behavior stays; no test removed | yes |
| `docs` | docs and CONTEXT.md only | yes |
| `investigate` | read and run; no edits; report with `file:line` refs | no |
| `review` | read a PR; post line comments through Oasis | no |

Each playbook ends with the same stop rule: stop when every criterion is done and verified, or when blocked (ask through Oasis), or when the work needs something outside the brief (report it; do not expand the task).

### Helper skills

| Skill | Use |
|---|---|
| `brief` | The brief format: goal, numbered criteria, files likely touched, out of scope |
| `evidence` | What proof to give per criterion: test names, command output, simulator screenshot for UI |
| `pr` | `.oasis-pr/body.md`: summary, why, changes, criteria boxes, evidence, test plan |
| `xcode` | Build, test and run Apple apps on simulators and devices; screenshots, video and logs. The one way every agent uses Xcode tools |
| `handoff` | Pass a task to another vendor when a plan limit hits |
| `context-freshness` | Refresh a CONTEXT.md file map when files are added, moved or removed |
| `git-hygiene` | Small commits, no unrelated changes, rebase onto the base |
| `debugging` | Reproduce first, one change at a time, explain the cause before the fix |
| `lead` | The lead's rules (below) |

## Injection: one note, then the agent loads what it needs

Every agent Oasis starts, lead or worker and on any vendor, gets the same short note (`oasisNote()`). The lead gets it in its system prompt (`systemPrompt()` in `src/agent/prompt.ts`, used by both of its loops). A worker gets it as the first lines of its brief, which is its first message and is logged, so it reaches every runtime the same way:

```
You are an Oasis agent. Skills are in ~/.agents/skills (read-only), one folder per skill with a SKILL.md.
Read only the skills your work needs.
Your playbook: ~/.agents/skills/bugfix/SKILL.md. Read it before you start.
```

The last line is in a worker's note only, and names the playbook the lead chose. The lead's note names `lead/SKILL.md` instead. Nothing else is fed in: no skill bodies in the prompt, no vendor skill folders, no plugins.

What this needs from each runtime:

- **Read access to `~/.agents/skills`.** Claude Code (lead and workers): the resolved folder is in `additionalDirectories`. Antigravity: `agy acp --add-dir <resolved folder>`, since its sandbox blocks reads outside the workspace. The brief forbids writes there.
- **The worktree rule has one exception.** `WORKER_RULES` says to stay inside the worktree, except to read `~/.agents/skills`.
- **The lead's own checks.** `scopedPath` (`src/tools/scope.ts`) accepts the skills folder besides the repos and expands `~/`. `parseCommand` still refuses `~` in a command, except `~/.agents/skills`, which it expands to the real path.

Reconstructable from the log (the rule in [../AGENTS.md](../AGENTS.md)):

- The note is logged as sent.
- At session start the daemon logs a `context` event with the skills home. The agent-kit commit there names the exact text of every skill.
- Each skill read is a normal tool call in the log (`Read ~/.agents/skills/...`).
- If a worker ends its first turn without reading its playbook, the daemon logs it and sends one reminder, like the refusal nudge today.

The user's own setup still applies: Claude Code workers run with `settingSources: ["user", "project", "local"]`, and Antigravity reads its own config, so the repo's CLAUDE.md, AGENTS.md and the user's own skills still reach the worker. Open point: user-level hooks (such as the caveman hook) also run in workers. Keep for now; revisit when the SDK can load `user` without hooks.

## Checks: the daemon checks facts, the lead checks meaning

### Daemon (mechanical, like a PR's merge box)

Only these, all without a model:

| Check | How | Exists today |
|---|---|---|
| Build and tests pass | The task's or repo's check command in the worktree | Yes |
| Merges cleanly | `git merge-tree --write-tree origin/<base> HEAD` before the PR opens or updates; after another PR merges, `autoRebase` | Partly (after merges only) |
| GitHub CI | `statusCheckRollup` on the PR, when the repo has CI | Read today; not a gate |
| PR content present | `.oasis-pr/body.md` exists, with a box for every criterion | Box parsing exists (`criteriaTicks`) |

A failed check resumes the worker with the output. After three failures the task is `stuck` (as today). The task card shows these as a merge box: check, conflicts, CI.

### Lead (judgment)

When a task reaches `prReady`, the lead gets a review turn with the brief, the diff, `body.md` and the evidence. For each criterion it records a verdict with a new tool, `oasis.review_task`:

```json
{ "task": 45, "criteria": [{ "n": 1, "ok": true }, { "n": 2, "ok": false, "note": "chips wrap on small widths" }], "decision": "changes" }
```

- `decision: "accept"`: all criteria are met. The lead tells the user, who merges (or the lead merges where the workspace allows).
- `decision: "changes"`: the notes go back to the worker as a change request.
- The worker's ticks in `body.md` stay as the worker's claim. The app shows two marks per criterion: the worker's claim and the lead's verdict.

## The lead's rules (`skills/lead/SKILL.md`)

- Classify each request into one playbook, or answer it in chat when no code changes.
- Split work into tasks that do not touch the same files.
- Pick the worker model from the playbook's `model_tier` and the vendors that are signed in: `small` = Haiku or Gemini Flash, `mid` = Sonnet, `large` = Opus. After a failed review, go one size up.
- Write the brief in the `brief` format, with criteria the lead can judge from the diff and evidence.
- Review every finished task with `oasis.review_task` before telling the user it is done.

## What comes from the user's own library

Read on 2026-11-25. The content is adapted into the package; the originals stay where they are and are not read at run time.

| Source | Taken into |
|---|---|
| `~/.claude/workflows/feature.js`, `bugfix.js` | `feature`, `bugfix` steps; the sonnet → opus → fable ladder becomes the lead's model rule |
| `~/.claude/agents/spec-writer.md`, `implementer.md`, `verifier.md` | `brief`; playbook implement steps; the lead's review |
| `~/.agents/skills/orchestration`, `~/.gemini/config/skills/subagent-driven-dev` | `lead`: delegate, then review before reporting |
| `~/.claude/skills/handoff` | `handoff` (instruction-handoff mode) |
| `~/.agents/skills/sim-driver` | `xcode`, made app-neutral (`xcodebuild`, `xcrun simctl`, `xcrun devicectl`) |
| `~/.claude/skills/workspace-ecosystem-architect` | `context-freshness` (the freshness rule only) |
| Plugin `superpowers` (debugging, TDD, verification before completion) | `debugging`, `bugfix`, `evidence` |
| Plugins `code-review`, `pr-review-toolkit`, `security-guidance` | `review` |
| Plugin `commit-commands` | `pr`, `git-hygiene` |

Not taken: `caveman`, `caveman-html`, `nexus`, `coursework-scaffold`, `atlas-*` (retired), `glassmorphism-ui`, `motion-design`, `react-components`, `design-drop-port`, `humanize`, `graphify`, `reverse-engineer-anything`, `find-skills`, and the business plugins.

## Contract changes (made with the build, in the same change)

- `task.create` and `plan.propose` tasks: `playbook?: string`. Absent = `feature`.
- `Task.playbook`; `Task.criteria[]` gains `verdict?: {ok, note?}` from the lead.
- Lead tool `oasis.review_task` (above).
- Snapshot `playbooks`: `[{id, title, description, pr, model_tier}]` from the frontmatter, for the task chip and the plan picker.
- Task `merge_box`: `{check, conflicts, ci}`, each `pass | fail | pending | none`.
- `readiness` gains `skills`.

## Build order

1. Skills read from `~/.agents/skills` (agent-kit), readiness check.
2. The Oasis note for every agent; read access for both runtimes; playbook on tasks; the "playbook not read" reminder.
3. `skills/lead` and the review turn with `oasis.review_task`.
4. Merge box: conflict check before the PR opens, CI rollup as a gate.
5. App: playbook chip, merge box and the two criterion marks on the task card; picker in plans.

Each step: tests, `scripts/verify.sh --full`, then a run on a real workspace with both vendors. Step 1 is also tested on a clean user home (`OASIS_USER_HOME`): install, setup, then check that a fresh `claude` and `agy` read the skills.
