# Main's loop: faults and limits pinned as expected failures

Each test here fails on main for the reason its header states (`it.effect.fails`). A fix makes it
pass, and moves it out of here into the normal run with the fix.

Faults to fix after the switch:

- `withheldMerge`, `withheldMergeAsAResumeRun`, `stackListingDisagreesAtMerge` (ours; the Rust's
  merge reads once and never withholds): a merge the screening withholds every time, because two
  reads a moment apart disagree, holds its lane for ever. A fix needs a count of consecutive
  disagreements on the run, cleared by any other outcome, on the job's path and a resumed merge's,
  and ejects past it saying its merge was withheld.
- `deletedPr` (as the Rust's): a PR GitHub no longer has holds its trunk for good. A fix treats it
  as gone at the unit's read, which every path goes through, not at each exit.
- `mergeReplyLostPastTheErrorBound` (as the Rust's): a merge whose reply GitHub lost, past
  `JOB_ERRORS_FOR`, is ejected though it merged, when the next read of the PR fails too.
- `resumedMergeStatusFailing` (as the Rust's): a pending merge whose status read fails becomes a
  resumed merge that never meets the job's error bound; the lane waits through a GitHub incident.
- `forkReadFailingInTheSync` (as the Rust's): a fork PR's own read failing in the sync fails its
  trunk's tick.
- `budgetSpentOnEveryReadOfALeavingPr`: a PR a person unlabelled and closed, whose every read finds
  the alarm's budget spent, holds its trunk: the sync's read of it as it lets it go fails the tick.
  One fix for it, `deletedPr` and `forkReadFailingInTheSync`: an exit that cannot read the PR still
  lets it go, from what the lane already holds.

Stated limits, as the Rust's:

- `readsFailingRetryAndSay`: a PR whose reads keep failing has its job run again at every poll until
  `JOB_ERRORS_FOR`, then is ejected.
- Not pinned here: a merge asked whose PR's read then fails for good holds its lane, as the Rust's
  `resume_merge` does at each tick. Seeing it through apart from the lane needs a state of its own.
