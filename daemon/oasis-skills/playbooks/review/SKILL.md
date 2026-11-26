---
name: review
description: Review a pull request for correctness, safety and fit with the brief. Post line comments; change nothing.
oasis:
  kind: playbook
  pr: false
  branch: review/
  model_tier: large
---

# Review

1. Do not edit files and do not commit.
2. Read the PR's description, its diff and the code around each change.
3. Check, in this order:
   - Correctness: logic errors, edge cases, error handling, races.
   - Safety: secrets, injection, unsafe input, permissions.
   - Tests: new behavior has tests; no test was weakened.
   - Fit: the change does what the PR says and nothing more; it follows the repo's rules.
4. Run the check command when it is cheap.
5. Report each finding with `path:line`, what is wrong, a concrete case that breaks, and a fix. Mark each one important or nit. Leave style preferences out.

## Stop

Stop when every changed file is read. No findings is a valid result: say so.
