---
name: evidence
description: What proof to give for each acceptance criterion, and how to collect it.
---

# Evidence

Give proof for each criterion. A claim without proof is not done.

| Change | Proof |
|---|---|
| Logic | The test name and its passing output |
| Bug fix | The new test's output before the fix (fails) and after (passes) |
| iOS UI | A simulator screenshot of the screen (skill `ios-sim`) |
| Web UI | A browser screenshot |
| CLI or API | The exact command and its output |
| Docs | The command you ran to confirm each documented command |

- Save screenshots in `.oasis-pr/` and embed them in `body.md` as `![what it shows](./name.png)`.
- Paste only the lines that prove the point, not whole logs.
- Never claim a test passed that you did not run.
