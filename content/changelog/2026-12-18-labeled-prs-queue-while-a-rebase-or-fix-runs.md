---
title: A PR labeled while another rebases or gets a fix joins the queue at once
kind: fixed
---

The queue now takes in a newly labeled PR, and tells it its place, while another PR's rebase, conflict resolution or agent fix is running. Before, it waited until that step ended, which could take an hour.
