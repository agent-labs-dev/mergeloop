---
title: Large pull requests get a full review
kind: fixed
pr: 398
---

A pull request that changes more files than one reviewer can read before its turns run out is now split into parts by file, each with reviewers of its own, and their findings are merged into one review. Before, the review of such a pull request ran out of turns every time and held it in the queue. A part that gets no answer still fails the review, so no file merges unread.
