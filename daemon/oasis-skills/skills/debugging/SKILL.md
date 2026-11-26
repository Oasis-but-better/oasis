---
name: debugging
description: Find the cause of a failure methodically before changing code.
---

# Debugging

1. Reproduce: get the failure on demand, with the exact command and output.
2. Narrow: find the smallest input or the first commit that fails (`git bisect` when the history is long).
3. Read the code on the failing path. Form one hypothesis.
4. Test the hypothesis with one change or one log line. Undo what did not help.
5. State the cause in one or two sentences before you fix it.
6. After the fix, rerun the reproduction to confirm it is gone.

Do not change several things at once. Do not silence an error to make a test pass.
