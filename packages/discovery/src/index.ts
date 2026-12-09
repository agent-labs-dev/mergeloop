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
// survives a crash, coalesces with its repeats, and waits behind a rate limit. The run is one at
// a time (`Discovered.hold`), so no two reads of different installations interleave their writes.
//
// What holds, and where:
//
// 1. Asks are a durable set. `ask` returns once the upsert is committed (`Discovered.ask`, one
//    statement); asking again bumps the ask's generation and nothing else. A run takes asks with
//    their generations (`due`) and settles them in the same batch as the write of the read that
//    served them (`writeInstallation`, `writeRepository`, `settle`, `escalate`): a crash before
//    that batch leaves every ask; the batch deletes an ask only at the generation the run took,
//    so one asked again while its read was in flight stays, due at once, for a later read.
//    `retry` and a stopped run delete nothing.
//
// 2. Truth at the time of writing. Every record a run writes is what `Installations` answered in
//    that run, as the App or as the installation the App minted a token for: the account from
//    `installation`, the repositories from `repositories` and `configured`, or one repository
//    from `installationOf`, `repository` and `configured`. Nothing of a delivery's payload is
//    written; an ask carries ids only. "Gone":
//    - An installation is gone only when `GET /app/installations/{id}`, signed as the App,
//      answers 404. Then, and only then, `forgetInstallation`. Not a 403, a 401, a 410, a 5xx, a
//      rate limit, a spent budget, a network failure, a suspended installation, a token GitHub
//      will not mint, nor a delivery's `deleted` action.
//    - A repository is gone from an installation only when that installation's whole listing,
//      read in the same run with its own token after GitHub said it exists and is not suspended,
//      lacks it (`writeInstallation`); or when the installation is gone. Not a 404 of the
//      repository, nor `installationOf` naming another installation or none, nor a GraphQL node
//      GitHub cannot show: those ask for the installation's listing instead (`escalate`).
//
// 3. Convergence. A run's reads are of the present and each write replaces what it covers: an
//    installation's write makes its live repositories exactly its listing, by id; a repository's
//    write sets its one row. Every change on GitHub's side is followed by a delivery that asks
//    for what it changed (the webhooks' table), and a lost or late one by the scan, which asks
//    for every installation GitHub lists and every one the workspace knows. A read that began
//    before a change is followed by the change's own ask, whose generation outlives that read.
//    So once GitHub stops changing and the asks are drained, a read made after the last change
//    has written every record. Repositories are keyed by GitHub's id: a rename is a new name on
//    the same row, a transfer the same id live in another installation, a deleted and recreated
//    repository a new id beside the former row.
//
// 4. Tenancy. A read made with installation A's token writes A's rows: `writeInstallation` and
//    `writeRepository` take A's id and write only rows under it, with one exception, the
//    transfer `Workspaces.setEnabled` records: a live row of an id that A's own read lists is
//    retired in the other installation. One repository's read writes under A only when GitHub,
//    as the App, says A is the installation that has it: a public repository answers any
//    installation's token.
//
// 5. Bounded. `drain`: `RUN_BUDGET` requests to GitHub, `D1_BUDGET` calls to D1, each enforced
//    by a counter the run carries (`RequestCount`, `D1Calls`); the rest stay asks. The first unit
//    of a run has the whole GitHub budget, more than the largest read, so a run serves at least
//    one ask unless GitHub refuses it; a failing read waits `backoff(tries)` behind the others,
//    and a large installation costs one read of at most 152 of the budget. A rate limit ends the
//    run with the ask it was serving untouched, first again next run. `scan`: `SCAN_PAGES` pages,
//    `SCAN_BUDGET` requests, and keeps its page.
//
// 6. Cheap when hot. Many asks for one repository while its read is pending are one row and one
//    read; an installation's read takes its repositories' due asks with it and settles them.
export { ask, rereads } from "./ask.ts";
export {
  backoff,
  D1_BUDGET,
  type Drained,
  DrainFailed,
  drain,
  FORGET_LIMIT,
  HOLD_MS,
  RUN_BUDGET,
  UNIT_D1,
  UNITS_PER_CALL,
} from "./drain.ts";
export { SCAN_BUDGET, SCAN_PAGES, ScanFailed, type Scanned, scan } from "./scan.ts";
