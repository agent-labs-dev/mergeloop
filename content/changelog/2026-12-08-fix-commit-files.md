---
title: CI fixes leave tool downloads out of your pull request
kind: fixed
---

When the agent fixes a failed check, its commit includes the new files it stages for the fix. Tool downloads and temporary check output stay out of the pull request.
