---
title: Reviews and rebases of large repos no longer fail on a slow start
kind: fixed
pr: 744
---

A fetch from a large repo is no longer cut off while GitHub is still preparing it, so reviews and queue runs there stop failing with `curl 28 Operation too slow`. A connection that goes silent is still dropped after a minute.
