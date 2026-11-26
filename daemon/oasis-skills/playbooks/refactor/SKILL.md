---
name: refactor
description: Change the structure of code while keeping its behavior. Tests stay and pass.
oasis:
  kind: playbook
  pr: true
  branch: refactor/
  model_tier: mid
---

# Refactor

1. Run the check command before you change anything. Note which tests pass.
2. Change structure in small steps. Run the tests after each step.
3. Do not remove or weaken a test. Moving a test is fine; say where it went.
4. Do not change behavior. If a behavior change is needed, stop and report it.
5. Run the check command at the end. The same tests must pass.
6. In `.oasis-pr/body.md`, explain the new structure and why it is better.

## Stop

Stop when the structure in the brief is in place and the same tests pass.
