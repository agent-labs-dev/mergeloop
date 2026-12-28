---
title: PRs authored by a file's sole code owner are no longer held for review
kind: fixed
---

When a changed file's only code owner in `CODEOWNERS` is the PR author, MergeLoop no longer holds the PR waiting for a self-approval GitHub does not allow.
