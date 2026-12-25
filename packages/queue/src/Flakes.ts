// The failed jobs the queue ran again, the Rust's `Flakes` (`crates/mergepatrol/src/queue.rs`): by
// PR and the commit they ran on, until its checks are read; then, by PR and commit, what passing
// showed, for the comment the PR merges with. A stack's PR keeps a note for each of its layers'
// commits. With them, the heads on which GitHub ran none again, which the Rust kept in getting
// ready's memory: here getting ready may be off, and the lane still reads them.
//
// The Rust kept all of it in its process. Here it is in the store (`flakes`), written with the step
// that decides it, so an object that sleeps between a rerun and its checks keeps it. Keyed by PR,
// not by lane: a PR is in one lane at a time, as no lane takes in a unit with a PR another lane
// holds (`unitsInto`), and a refusal follows it to another.
import type { PrNumber } from "@mergeloop/core";
import { Checks } from "@mergeloop/github";
import type { QueueStore, StoreError } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Pending } from "./Step.ts";

/** How long GitHub may take to show the failed jobs it was asked to run again as running. */
export const RERUN_STARTS_WITHIN = Duration.minutes(2);
/** How often to read whether they show as running: the Rust's `RERUN_POLL`. */
export const RERUN_POLL = Duration.seconds(5);

/** What passing showed of the jobs that ran again on a commit: the PRs it notes, and each job. */
export interface Passed {
  readonly prs: ReadonlyArray<PrNumber>;
  /** Each job that ran again, as the PR's history records it. */
  readonly each: string;
}

const Jobs = Schema.Array(
  Schema.Struct({
    name: Schema.String,
    url: Schema.String,
    cause: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("step"), step: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("infrastructure"), conclusion: Schema.String }),
    ]),
  }),
);
const JobsJson = Schema.fromJsonString(Jobs);
const encodeJobs = Schema.encodeSync(JobsJson);
const decodeJobs = Schema.decodeUnknownSync(JobsJson);

type R<A> = Effect.Effect<A, StoreError, QueueStore>;

const reranOn = (p: Pending, n: PrNumber, sha: string): R<Option.Option<typeof Jobs.Type>> =>
  Effect.map(p.flakesOf(n), (rows) =>
    Option.map(Option.fromNullishOr(rows.find((r) => r.head === sha && r.kind === "reran")), (r) =>
      decodeJobs(r.body),
    ),
  );

/** Whether GitHub Actions was asked to run some of PR `n`'s failed jobs again on `sha`. */
export const ranAgainOn = (p: Pending, n: PrNumber, sha: string): R<boolean> =>
  Effect.map(reranOn(p, n, sha), Option.isSome);

/** GitHub Actions was asked to run `jobs` of the PRs `prs` again on `sha`: added to what was. */
export const ranAgain = (
  p: Pending,
  prs: ReadonlyArray<PrNumber>,
  sha: string,
  jobs: ReadonlyArray<Checks.FailedJob>,
): R<void> =>
  Effect.gen(function* () {
    for (const n of prs) {
      const known = [...Option.getOrElse(yield* reranOn(p, n, sha), () => [])];
      for (const job of jobs) if (!known.some((k) => k.url === job.url)) known.push(job);
      p.setFlake({ pr: n, head: sha, kind: "reran", at: p.now, body: encodeJobs(known) });
    }
  });

/**
 * The Rust's `report_rerun_passed`: the jobs that ran again on `sha` passed, so their failure was
 * likely flaky. Noted on each of `prs` they ran for, for the comment it merges with, in the step
 * that reports it: one cut short reports it again.
 */
export const reportPassed = (
  p: Pending,
  prs: ReadonlyArray<PrNumber>,
  sha: string,
): R<Option.Option<Passed>> =>
  Effect.gen(function* () {
    const noted: Array<PrNumber> = [];
    const jobs: Array<Checks.FailedJob> = [];
    for (const n of prs) {
      const known = yield* reranOn(p, n, sha);
      if (Option.isNone(known)) continue;
      noted.push(n);
      for (const job of known.value) if (!jobs.some((k) => k.url === job.url)) jobs.push(job);
    }
    if (noted.length === 0) return Option.none();
    const each = jobs
      .map(
        (job) =>
          `\`${job.name}\`, ${Checks.displayJobFailure(job.cause)} ([failed attempt](${job.url}))`,
      )
      .join("; ");
    const note = `Its failed jobs passed when they ran again, so their failure was likely flaky: ${each}.`;
    for (const n of noted) {
      p.dropFlake(n, sha, "reran");
      p.setFlake({ pr: n, head: sha, kind: "passed", at: p.now, body: note });
    }
    return Option.some({ prs: noted, each });
  });

/** What passing showed of PR `n`'s flaky jobs, by commit, for its merge comment. */
export const notes = (p: Pending, n: PrNumber): R<Option.Option<string>> =>
  Effect.map(p.flakesOf(n), (rows) => {
    const passed = rows.filter((r) => r.kind === "passed").map((r) => r.body);
    return passed.length === 0 ? Option.none() : Option.some(passed.join("\n\n"));
  });

/** GitHub ran none of PR `n`'s failed jobs again on `sha`: never asked there again. */
export const refusedRerun = (p: Pending, n: PrNumber, sha: string): void =>
  p.setFlake({ pr: n, head: sha, kind: "refused", at: p.now, body: "" });

/** Whether GitHub ran none of PR `n`'s failed jobs again on `sha`. */
export const rerunRefused = (p: Pending, n: PrNumber, sha: string): R<boolean> =>
  Effect.map(p.flakesOf(n), (rows) => rows.some((r) => r.head === sha && r.kind === "refused"));
