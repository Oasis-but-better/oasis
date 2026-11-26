# Playbooks and the Oasis skills package

Status: spec, not built. Scope: Claude Code and Antigravity only (see [workers.md](workers.md), "Turned-off vendors"). Other vendors are added one at a time later, each with its own injection section here.

## Goal

One chat per workspace. The lead is a high-judgment model: it reads the request, picks the task type, writes the brief and picks a worker model. Workers are smaller models. Each task type has a playbook: a `SKILL.md` that says how that kind of work is done and what a finished PR must carry. The lead decides *what*; the playbook decides *how*; the daemon checks the result.

## Setup on any machine

The package is part of the repo and ships in every app slot, so nothing depends on the Mac it was written on. On a new Mac the user only:

1. Clones the repo and runs `./install.sh`, then `oasis setup` (as today).
2. Installs and signs in to the vendor CLIs they use: `claude` and `agy`.

Everything else is automatic:

- **No user paths.** Skill text names no folder outside the repo and no user name. The sources in "What comes from the user's own library" are where content was adapted from; the package does not read them.
- **Claude Code needs no files.** The daemon passes the slot's package path to the Agent SDK on every run. A new Claude install works on its first task.
- **Antigravity links are kept by the daemon.** `ensureSkills()` (new, `src/workers/skills.ts`) makes or fixes the `oasis-*` links. It runs in `oasis setup`, in `oasis update` after the build (next to `installVault`), at daemon start, and after each CLI check (every 15 minutes). So an `agy` installed after setup gets the links within 15 minutes, with no command. When `~/.gemini/config` does not exist yet, it is created only once `agy` is on PATH.
- **Idempotent and owned.** It creates, repoints or removes only `oasis-*` names whose target is inside `~/.oasis/app/`. A user's own skill with the same name is left alone and reported. A package skill that was removed loses its link on the next run.
- **Turned-off vendors get nothing.** Only vendors in `ACTIVE_PROVIDERS` get links or checks. Adding a vendor later means one injection row below and one entry in that list.
- **Setup checks match.** `oasis setup` checks only the vendors that are on (Claude Code and Antigravity); Codex is no longer listed.

The readiness check `skills` (below) shows the result in the app, so a broken link is visible without a terminal.

## The package

Folder `daemon/oasis-skills/`, shipped in each app slot. It is also a Claude Code plugin, so the same files serve both vendors:

```
daemon/oasis-skills/
  .claude-plugin/plugin.json      name "oasis", version = package version
  skills/
    feature/SKILL.md              playbooks (one per task type)
    bugfix/SKILL.md
    hotfix/SKILL.md
    chore/SKILL.md
    refactor/SKILL.md
    docs/SKILL.md
    investigate/SKILL.md
    review/SKILL.md
    brief/SKILL.md                helper skills (loaded on demand)
    evidence/SKILL.md
    pr/SKILL.md
    ios-sim/SKILL.md
    handoff/SKILL.md
    context-freshness/SKILL.md
  lead.md                         the lead's judgment rules (inlined in its prompt, not a skill)
```

Every `SKILL.md` has `name` and `description` frontmatter (Antigravity drops a skill without them). Playbooks add Oasis keys that the daemon reads:

```yaml
name: bugfix
description: Fix a reported defect with a failing test first.
oasis:
  kind: playbook
  pr: true                 # investigate and review: false
  branch: fix/             # branch prefix
  base: default            # hotfix: the release branch the lead names
  model_tier: small        # small | mid | large: the lead's default worker size
  gates: [test_added, checks_pass, evidence]
```

### Playbooks

| Playbook | Shape | PR | Gates |
|---|---|---|---|
| `feature` | spec → implement → checks → docs refresh | yes | checks pass, docs touched when contract changes, evidence |
| `bugfix` | reproduce → failing test → fix → checks | yes | a test that failed before, checks pass |
| `hotfix` | smallest fix on the named base, no refactor | yes | checks pass, diff small (lead sets a line budget) |
| `chore` | routine cleanup, deps, config; no behavior change | yes | checks pass, no public API change |
| `refactor` | behavior kept, structure changed | yes | checks pass, no test removed |
| `docs` | docs and CONTEXT.md only | yes | only doc paths changed |
| `investigate` | read, run, report; no edits | no | report with findings and file:line refs |
| `review` | read a PR, post line comments | no | comments posted through Oasis |

### Helper skills

Loaded by the worker when the task needs them, not on every task.

| Skill | Use |
|---|---|
| `brief` | The brief format the lead writes and the worker reads: goal, criteria, files, out of scope |
| `evidence` | What proof each playbook needs: test names, check output, simulator screenshot for UI |
| `pr` | PR title and body: summary, evidence, test plan, attribution lines |
| `ios-sim` | Build, install and screenshot on the simulator for UI evidence |
| `handoff` | Pass a task to another vendor when a plan limit hits: brief, branch diff, step summary |
| `context-freshness` | Refresh a folder's CONTEXT.md file map when files are added, moved or removed |

## What comes from the user's own library

Read on 2026-11-25. Taken means its content is adapted into the package; the original stays where it is.

| Source | Taken into |
|---|---|
| `~/.claude/workflows/feature.js`, `bugfix.js` | `feature`, `bugfix` phases; the sonnet → opus → fable retry ladder becomes the lead's rule for a retry's model |
| `~/.claude/agents/spec-writer.md`, `implementer.md`, `verifier.md` | `brief` (spec shape), playbook implement and verify steps |
| `~/.agents/skills/orchestration`, `~/.gemini/config/skills/subagent-driven-dev` | `lead.md`: delegate, then review and verify before reporting |
| `~/.claude/skills/handoff` | `handoff` (instruction-handoff mode only) |
| `~/.agents/skills/sim-driver` | `ios-sim`, made app-neutral (`xcrun simctl`, no Fulcrum paths) |
| `~/.claude/skills/workspace-ecosystem-architect` | `context-freshness` (the freshness rule only, not the scaffolder) |
| Plugins `superpowers` (debugging, TDD, verification before completion) | `bugfix` reproduce-first steps, `evidence` |
| Plugins `code-review`, `pr-review-toolkit`, `security-guidance` | `review` checklist |
| Plugin `commit-commands` | `pr` |

Not taken: `caveman`, `caveman-html` (the user's chat style; the app has its own), `nexus`, `coursework-scaffold`, `atlas-*` (retired), `glassmorphism-ui`, `motion-design`, `react-components`, `design-drop-port`, `humanize`, `graphify`, `reverse-engineer-anything`, `find-skills`, and the business plugins. Domain skills such as `design-drop-port` stay in the user's library; a worker can still use them (next section).

## The user's own skills in a worker

Claude Code workers run with `settingSources: ["user", "project", "local"]` (`src/workers/claudeSdk.ts`), so they already load the user's skills, CLAUDE.md files and hooks. Antigravity loads `~/.gemini/config/skills`, `<workspace>/.agents/skills` and `AGENTS.md`/`GEMINI.md`. This stays: the repo's own rules must reach the worker. One effect to decide in phase 1: user-level hooks (the caveman SessionStart hook) also run in workers. Proposal: workers keep `project` and `local`, and get `user` without hooks once the SDK allows that; until then, keep `user`.

## Injection

The rule from [../AGENTS.md](../AGENTS.md): anything a model sees must be reconstructable from the session log. So text Oasis sends is logged as it is sent, and skills a vendor loads by itself are logged by name and content hash. The package is in git, so a hash names exact text.

### The playbook: inlined, both vendors

A task carries `playbook` (an id from the table). When the worker starts, the daemon puts the playbook's body (frontmatter removed) at the top of the first prompt, then the brief:

```
[Oasis playbook: bugfix @<sha256 first 12>]
<playbook body>

[Brief]
<the lead's brief>
```

This needs no vendor feature, works the same on Claude Code and Antigravity, and lands in the log as the first user message. A resumed session does not resend it.

### Helper skills: native discovery

| Vendor | How it finds the package |
|---|---|
| Claude Code (Agent SDK) | `plugins: [{ type: "local", path: <slot>/daemon/oasis-skills }]` on `query()`; skills appear as `oasis:<name>`. Nothing is written to `~/.claude`. The `print` runtime passes `--plugin-dir` instead |
| Antigravity (ACP) | `ensureSkills()` links `~/.gemini/config/skills/oasis-<name>` → `~/.oasis/app/current/daemon/oasis-skills/skills/<name>` (see "Setup on any machine"). The links go through `current`, so they follow the slot switch |

At session start the daemon appends a `context` event: `{skills: [{name, sha}]}` for the package. When a vendor reports a skill load in its stream, the mapper logs it as a tool call (`vendor_tool: "skill"`).

A readiness check `skills` reports `ok` when the package exists in the live slot and, for each active vendor that is installed, its links point into it. It reports `warn` with the name when a user skill blocks an `oasis-*` link. The daemon repairs links itself, so there is no hint to run.

### The lead

The lead's rules (`lead.md`) are always needed, so they are prompt text, not a skill. They go after `systemPrompt()` and `vendorNote()` in `src/agent/vendorLead.ts`, with a playbook catalog: one line per playbook (`id`, `description`, `model_tier`). The Claude lead gets it as the system prompt; the Antigravity lead gets it in its first prompt, as today.

`lead.md` covers:

- Classify each request into one playbook, or answer it in chat when no code changes.
- Split work into tasks that do not touch the same files.
- Pick the worker model from the playbook's `model_tier` and the vendors that are signed in: `small` = Haiku or Gemini Flash, `mid` = Sonnet, `large` = Opus. On a retry after a failed check, go one size up.
- Write the brief in the `brief` format.
- After a worker finishes, read its diff and evidence before telling the user it is done.

## Contract changes (made with the build, in the same change)

- `task.create` and `plan.propose` tasks: `playbook?: string`. Absent = `feature`.
- `Task.playbook`.
- Snapshot `playbooks`: `[{id, title, description, pr, model_tier, version}]` from the package, so the app shows a chip on each task and lets the user change it in a plan.
- `readiness` gains `skills`.

## Daemon checks (gates)

Before it opens the PR, the manager reads the playbook's `gates`. A gate that fails sends the task back to the worker with the reason, like a failed check. `investigate` and `review` never open a PR; their result is the final message (and, for `review`, the comments).

## Build order

1. Package with the eight playbooks; `playbook` on tasks; inlined playbook in the first prompt; log line. Both vendors.
2. Helper skills: SDK `plugins` option, `ensureSkills()` in setup, update, daemon start and CLI checks, readiness check, skill-load logging. Test it on a clean user home (`OASIS_USER_HOME`): install, setup, then install `agy` and see the links appear.
3. `lead.md` and the playbook catalog in the lead's prompt; model tiers.
4. Gates in the manager.
5. App: playbook chip on tasks, picker in plans.

Each step: tests, the gate (`scripts/verify.sh --full`), a run on a real workspace with both vendors.
