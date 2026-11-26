---
name: context-freshness
description: Keep CONTEXT.md file maps current when files are added, moved or removed.
---

# CONTEXT.md freshness

Some repos route agents through `CONTEXT.md` files: a root routing table, then a file map per folder.

- Before you read widely, open the nearest `CONTEXT.md`. It names the file you need.
- When your change adds, moves or removes files in a folder that has a `CONTEXT.md`, update that file map in the same change: one row per file, with what it holds.
- A new folder gets a row in its parent's `CONTEXT.md`.
- Do not rewrite maps you did not affect.
