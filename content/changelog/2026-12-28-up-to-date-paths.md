---
title: Require an up-to-date branch for chosen files only
kind: new
pr: 923
---

List files under **Up-to-date paths** in a repo's settings, such as `alembic/versions/**`. A PR
that changes one is rebased and tested again before it merges behind its branch, so two
migrations that each pass alone cannot merge untested together. Other PRs merge as before.
