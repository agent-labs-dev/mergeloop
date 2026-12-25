// Keeping the workspace's records of installations and repositories true to GitHub: `discover`,
// `discover_once` and `follow_renames` in `crates/mergepatrol/src/queue.rs`, as asks kept in D1
// and served by bounded runs.
//
// Three Effect functions, mounted by a later ticket: `ask` (the `Rereads` port the webhooks call,
// as `rereads`), `drain` (one bounded run that serves the asks: a cron, and an attempt in
// `waitUntil` after a delivery's response), `scan` (the periodic pass, which asks for every
// installation). Why asks in a table and a drain, rather than reading in the delivery: a read is
// up to 152 requests and a delivery's Worker has a response to give; a delivery is at least once
// and out of order, so it must never be what is written; and a table is the one place an ask
// survives a crash, coalesces with its repeats, and waits behind a rate limit. One run at a time
// holds the lease (`Discovered.hold`), as the App discovery first ran as; every batch it writes
// carries a guard that lets it in only while it still holds.
//
// What holds, and where:
//
// 1. Asks are a durable set. `ask` returns once the upsert is committed (`Discovered.ask`, one
//    statement); asking again bumps the ask's generation and nothing else. A run takes asks with
//    their generations (`due`) and settles them in the same batch as the write of the read that
//    served them (`writeInstallation`, `writeRepository`, `sighted`, `escalate`): a
//    crash before that batch leaves every ask; the batch deletes an ask only at the generation
//    the run took, so one asked again while its read was in flight stays, due just after the
//    run's time, for the next run's read. `retry`, a stopped run, and a write of a run that lost
//    its lease delete nothing.
//
// 2. Truth at the time of writing, each fact kept when it is learned, and nothing deleted. Every
//    record a run writes is what `Installations` answered in that run, as the App or as the
//    installation; nothing of a delivery's payload is written (an ask carries ids). An
//    installation's liveness has one writer, `Discovered.sighted`, called by every read that
//    learns it, at once and in its own batch: the installation's read (`GET
//    /app/installations/{id}`) and a repository's read that finds, as the App, the installation
//    it was asked under (`GET /repos/{o}/{r}/installation`). A listing that fails after either
//    leaves the installation seen alive. Its states:
//    - alive (no state, or neither column set): a sighting without `suspended_at`. It brings
//      back what its 404 retired (marked `gone_with_installation`, by that sighting alone, and
//      cleared by any other write of the row), but a row whose id or name is now another live
//      row's, which stays retired; no revival fails the batch.
//    - suspended: a sighting with `suspended_at`, kept from the first such; its queues are off
//      (`isOn`, `reposOn`); its repositories stay as they are.
//    - gone: a 404 as the App. Its live repositories are retired and marked, and it is read
//      again at `goneRecheck` of how long it has been gone: hourly at first (a moment's 404
//      heals within the hour), a quarter of that after, at most daily.
//    Its secrets, settings, fair-use records and account are never touched here, gone or not:
//    deleting an uninstalled tenant's is a separate, later decision, with its own review.
//    Nothing else retires an installation: not a 403, a 401, a 410, a 5xx, a rate limit, a spent
//    budget, a network failure, a suspension, a token GitHub will not mint, nor a delivery's
//    `deleted`. A run as another App than the one kept does nothing and fails loudly. The first
//    run after the migration, no App kept, keeps its App only once that App lists, in its first
//    `CONFIRM_PAGES` pages, an installation the workspace knows and has not seen gone (newest
//    first), or the workspace knows none; else it writes nothing and fails loudly, saying the
//    statement that keeps the App by hand (`confirmApp`, `claimByHand`).
//    A repository is gone from an installation when, in a run that read the installation as the
//    App and its listing as the installation: the listing, of one page, lacks it; or, of several,
//    lacks it and GitHub confirms it by its row's name (no such repository to the installation,
//    another repository under that name, or, as the App, another installation or none); or its
//    name is another listed repository's. Or when the installation is gone, or the repository is
//    listed in another installation. One repository's read never retires anything: a 404,
//    another id, another installation, or a node GraphQL cannot show asks for the installation
//    instead (`escalate`).
//
// 3. Convergence. A run's reads are of the present and each write replaces what it covers: an
//    installation's write makes its live repositories its listing, by id, retiring what is
//    confirmed gone; a repository's write sets its one row. Every change on GitHub's side is
//    followed by a delivery that asks for what it changed (the webhooks' table), and a lost or
//    late one by the scan, which asks for every installation GitHub lists and every one the
//    workspace keeps anything of. A read that began before a change is followed by the change's
//    own ask, whose generation outlives that read. So once GitHub stops changing and the asks are
//    drained, the records equal GitHub, but for an
//    installation too large to read (below) and a config file GraphQL will not show (kept).
//
// 4. Tenancy. A read made with installation A's token writes A's rows: `writeInstallation` and
//    `writeRepository` take A's id and write only rows under it, with one exception, the
//    transfer `Workspaces.setEnabled` records: a live row of an id that A's own read lists is
//    retired in the other installation. One repository's read writes under A only when GitHub,
//    as the App, says A is the installation that has it: a public repository answers any
//    installation's token.
//
// 5. Bounded, and one unit's failure is its own. `drain`: `RUN_BUDGET` requests to GitHub,
//    `D1_BUDGET` calls to D1, each enforced by a counter the run carries (`RequestCount`,
//    `D1Calls`); the rest stay asks. Every list a run hands the store is bounded by what it
//    takes. A failing read backs off its own ask alone, `backoff(tries)`; the asks it carried
//    stay due, served by their own reads. A read that had the whole budget and still could not
//    finish counts a try too, and so does a read again that confirmed nothing (its own ask alone:
//    the asks it carried are due just after); the rows it could not confirm take turns,
//    `CONFIRM_CAP` a read, and stay live meanwhile, as the dashboard shows them. The store
//    refusing a unit's write for the unit's own data is that unit's try, and the run goes on; any
//    other failure of the store ends the run, the ask untouched (`storeFault`). A rate limit ends
//    the run with the ask it was serving untouched.
//    Known limit: an installation of more than `MAX_LISTING_PAGES × 100` (5,000) repositories is
//    `TooLarge`: logged with its size, its account written, its repositories left as they are, a
//    try each time; nothing is retired from a partial listing. With every call answered at once,
//    its read takes 152 of the 400 requests; if every call took its five attempts, 760: the run's
//    budget, not the read, is what bounds a run. `scan`: `SCAN_PAGES` pages, `SCAN_BUDGET`
//    requests, and keeps its page.
//
// 6. Cheap when hot. Many asks for one repository while its read is pending are one row and one
//    repository read (three requests, and a token); an installation's read takes up to
//    `COVERED` of its own repositories' due asks with it and settles them.
export { ask, rereads } from "./ask.ts";
export {
  backoff,
  CONFIRM_CAP,
  COVERED,
  D1_BUDGET,
  type Drained,
  DrainFailed,
  drain,
  drainHolding,
  HOLD_MS,
  RELEASE_MS,
  RUN_BUDGET,
  UNIT_D1,
  UNITS_PER_CALL,
} from "./drain.ts";
export { SCAN_BUDGET, SCAN_PAGES, ScanFailed, type Scanned, scan } from "./scan.ts";
