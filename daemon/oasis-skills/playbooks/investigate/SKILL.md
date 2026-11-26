---
name: investigate
description: Answer a question about the code or a failure. Read and run, change nothing, report findings.
oasis:
  kind: playbook
  pr: false
  branch: investigate/
  model_tier: mid
---

# Investigate

1. Do not edit files and do not commit.
2. Read the code and run commands that change nothing (tests, builds, logs, git log).
3. For a failure, reproduce it first (skill `debugging`).
4. Report in your final message:
   - The answer in one or two sentences.
   - Findings, each with a `path:line` reference or the exact command and output.
   - What you could not confirm, said plainly.
   - Suggested next tasks, each one line.

## Stop

Stop when you can answer with evidence, or when you know what is missing to answer.
