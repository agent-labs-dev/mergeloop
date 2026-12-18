// The failed jobs the queue ran again, the Rust's `Flakes` (`crates/mergepatrol/src/queue.rs`): by
// the lane and commit they ran on, until its checks pass; then, by PR and commit, what passing
// showed, for the comment the PR merges with. A stack's PR keeps a note for each of its layers'
// commits. With them, the heads on which GitHub refused to run a PR's failed jobs again, which the
// Rust kept in getting ready's memory: here getting ready may be off, and the lane still reads them.
// It all lives in memory, as the Rust's did: a restart forgets it.
import type { PrNumber } from "@mergeloop/core";
import { Checks } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Flakes } from "./Seams.ts";

/** What passing showed of the jobs that ran again on a commit: the PRs it notes, and each job. */
export interface Passed {
  readonly prs: ReadonlyArray<PrNumber>;
  /** Each job that ran again, as the PR's history records it. */
  readonly each: string;
}

export class FlakesMemory {
  /** By trunk and commit: the PRs on it, and the jobs that ran again. */
  readonly reran = new Map<string, { prs: Array<PrNumber>; jobs: Array<Checks.FailedJob> }>();
  /** By trunk and PR: what passing showed, by commit. */
  readonly passed = new Map<string, Map<string, string>>();
  /** By trunk and PR: the heads on which GitHub refused to run its failed jobs again. */
  readonly refused = new Map<string, Set<string>>();

  ranAgain(
    trunk: string,
    prs: ReadonlyArray<PrNumber>,
    sha: string,
    jobs: ReadonlyArray<Checks.FailedJob>,
  ): void {
    const at = `${trunk}\n${sha}`;
    const known = this.reran.get(at) ?? { prs: [], jobs: [] };
    for (const n of prs) if (!known.prs.includes(n)) known.prs.push(n);
    for (const job of jobs) if (!known.jobs.some((k) => k.url === job.url)) known.jobs.push(job);
    this.reran.set(at, known);
  }

  /**
   * The Rust's `report_rerun_passed`: the jobs that ran again on `sha` passed, so their failure was
   * likely flaky. Noted on each of their PRs, for the comment they merge with; forgotten only once
   * the report is kept (`reported`), so a step that fails to commit it reports it again.
   */
  reportPassed(trunk: string, sha: string): Option.Option<Passed> {
    const at = `${trunk}\n${sha}`;
    const known = this.reran.get(at);
    if (known === undefined) return Option.none();
    const each = known.jobs
      .map(
        (job) =>
          `\`${job.name}\`, ${Checks.displayJobFailure(job.cause)} ([failed attempt](${job.url}))`,
      )
      .join("; ");
    const note = `Its failed jobs passed when they ran again, so their failure was likely flaky: ${each}.`;
    for (const n of known.prs) {
      const notes = this.passed.get(`${trunk}\n${n}`) ?? new Map<string, string>();
      notes.set(sha, note);
      this.passed.set(`${trunk}\n${n}`, notes);
    }
    return Option.some({ prs: known.prs, each });
  }

  reported(trunk: string, sha: string): void {
    this.reran.delete(`${trunk}\n${sha}`);
  }

  notes(trunk: string, n: PrNumber): Option.Option<string> {
    const notes = this.passed.get(`${trunk}\n${n}`);
    return notes === undefined ? Option.none() : Option.some([...notes.values()].join("\n\n"));
  }

  /** Forgets the PRs, which left the queue. */
  forget(trunk: string, prs: ReadonlyArray<PrNumber>): void {
    for (const [at, known] of this.reran)
      if (at.startsWith(`${trunk}\n`) && known.prs.some((n) => prs.includes(n)))
        this.reran.delete(at);
    // A refusal is of a head, and stays: queued again at that head, it is not asked again.
    for (const n of prs) this.passed.delete(`${trunk}\n${n}`);
  }

  refusedRerun(trunk: string, n: PrNumber, sha: string): void {
    const heads = this.refused.get(`${trunk}\n${n}`) ?? new Set<string>();
    heads.add(sha);
    this.refused.set(`${trunk}\n${n}`, heads);
  }

  rerunRefused(trunk: string, n: PrNumber, sha: string): boolean {
    return this.refused.get(`${trunk}\n${n}`)?.has(sha) ?? false;
  }
}

/** The failed jobs the queue ran again, kept in `memory`, made with the queue's object. */
export const flakesOn = (memory: FlakesMemory = new FlakesMemory()): Flakes["Service"] =>
  Flakes.of({
    notes: (trunk, n) => Effect.sync(() => memory.notes(trunk, n)),
    ranAgain: (trunk, prs, sha, jobs) => Effect.sync(() => memory.ranAgain(trunk, prs, sha, jobs)),
    reportPassed: (trunk, sha) => Effect.sync(() => memory.reportPassed(trunk, sha)),
    reported: (trunk, sha) => Effect.sync(() => memory.reported(trunk, sha)),
    forget: (trunk, prs) => Effect.sync(() => memory.forget(trunk, prs)),
    refusedRerun: (trunk, n, sha) => Effect.sync(() => memory.refusedRerun(trunk, n, sha)),
    rerunRefused: (trunk, n, sha) => Effect.sync(() => memory.rerunRefused(trunk, n, sha)),
  });
