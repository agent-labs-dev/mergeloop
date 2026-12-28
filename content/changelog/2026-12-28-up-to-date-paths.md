---
title: Require an up-to-date branch for chosen files only
kind: new
pr: 923
image: /changelog/up-to-date-paths/after.png
---

List files under **Up-to-date paths** in a repo's settings, such as `alembic/versions/**`. A PR
that changes a matching file and is behind its branch is rebased and tested again before it
merges. It runs alone, so two migrations that each pass alone cannot merge untested together.
