---
name: brief
description: The format of a worker brief. The lead writes it; the worker reads it.
---

# Brief

A brief has these parts:

- **Goal:** one sentence: what is true when the task is done.
- **Acceptance criteria:** numbered. Each one can be judged from the diff, test output or a screenshot. "Works well" is not a criterion; "the list scrolls sideways on a 375 pt screen" is.
- **Files:** the files or folders the work likely touches.
- **Check command:** the command that must pass.
- **Evidence:** what proof the PR must show (test names, screenshots).
- **Out of scope:** what not to touch.

A worker that finds a criterion unclear asks through Oasis before it writes code.
