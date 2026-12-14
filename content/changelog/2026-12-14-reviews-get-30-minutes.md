---
title: Reviews get 30 minutes, and a push after one runs out is reviewed
kind: fixed
---

The agent's review now has 30 minutes instead of 15, and so does the check of its findings. Reviews of modest pull requests in large repositories were running out of time.

A review that runs out of time is still not retried on the same commit. A later push now gets its own review instead of failing without running, because a review's speed also depends on the model provider. A review that runs out of turns still carries to later pushes with the same budget.
