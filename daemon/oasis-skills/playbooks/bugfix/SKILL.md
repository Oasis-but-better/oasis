---
name: bugfix
description: Fix a reported defect. Reproduce it, add a test that fails, fix it, show the test passes.
oasis:
  kind: playbook
  pr: true
  branch: fix/
  model_tier: small
---

# Bugfix

1. Reproduce the defect first (skill `debugging`). Write down the exact steps, input and wrong output.
2. Find the cause. Say it in one or two sentences before you change code.
3. Add a test that fails because of the defect. Run it and keep its failing output.
4. Fix the cause, not the symptom. Keep the diff small.
5. Run the new test, then the full check command. Both must pass.
6. In `.oasis-pr/body.md` (skill `pr`), give the cause, the fix, the test name, and its output before and after.

## Stop

Stop when the test passes and every criterion is verified. If you cannot reproduce the defect, stop and report what you tried. Do not fix other bugs you find; list them in the PR body.
