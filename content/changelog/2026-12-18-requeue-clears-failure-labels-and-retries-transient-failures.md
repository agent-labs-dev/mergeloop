---
title: Requeued PRs start clean, and brief sandbox and fetch failures retry
kind: fixed
pr: 735
---

Requeueing a PR by hand clears its old failure labels, so it no longer looks failed while it waits again. A sandbox that fails to start or a fetch that fails briefly is retried instead of failing the PR.
