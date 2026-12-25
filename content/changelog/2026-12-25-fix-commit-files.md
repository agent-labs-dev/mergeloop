---
title: CI fixes leave downloads and check output out of your pull request
kind: fixed
pr: 407
---

When MergeLoop fixes a failed check, its commit holds the edits and only the new files the fix needs. Tools it downloaded and files that checks left behind are deleted before your checks run on the fix, so what passes is what lands on your pull request.
