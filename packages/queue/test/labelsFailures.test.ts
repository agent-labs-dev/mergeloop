// One PR's failure stops no other. Generated: of two PRs with label writes of the queue's, the
// first fails each way GitHub can fail a call of one PR (the PR not found, the repo not found,
// forbidden, gone, validation, server error, rate limit), at each call of one PR the outbox makes;
// the second ends as it would alone. Under GitHub's rate limit, which is the installation's, every
// PR waits. A read of one PR that does not add up is that PR's alone too.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoConfig } from "@mergeloop/core";
import {
  GitHub,
  type GitHubError,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  type PullRequest,
} from "@mergeloop/github";
import { QueueStore, RepoStore, StoreError } from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { asDecided, baselineOf, Reads } from "../src/Labels.ts";
import { deliver } from "../src/Outbox.ts";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

const LABELS = {
  trigger: TRIGGER,
  priority: "mergeloop:priority",
  failed: FAILED,
} as RepoConfig.Labels;

const pr = (n: number) => n as PrNumber;

const FAILURES: ReadonlyArray<readonly [string, () => GitHubError]> = [
  ["notFound", () => new GitHubNotFound({ what: "pull 1", pr: 1 })],
  ["repoNotFound", () => new GitHubNotFound({ what: "repo owner/name" })],
  ["forbidden", () => new GitHubFailed({ reason: "403 Forbidden" })],
  ["gone", () => new GitHubFailed({ reason: "410 Gone" })],
  ["validation", () => new GitHubFailed({ reason: "422 Unprocessable Entity" })],
  ["serverError", () => new GitHubFailed({ reason: "502 Bad Gateway" })],
  ["rateLimit", () => new GitHubRateLimited({ until: DateTime.makeUnsafe(Date.UTC(2030, 0, 1)) })],
];

/** `base`, its calls of PR 1 named `calls` failing with `fail()`. */
const failing = (
  base: GitHub["Service"],
  calls: ReadonlyArray<string>,
  fail: () => GitHubError,
): GitHub["Service"] => {
  const of1 = (name: string, n: number) => calls.includes(name) && n === 1;
  return GitHub.of({
    ...base,
    pullRequest: (repo, n) =>
      of1("pullRequest", n) ? Effect.fail(fail()) : base.pullRequest(repo, n),
    addLabel: (repo, n, label) =>
      of1("addLabel", n) ? Effect.fail(fail()) : base.addLabel(repo, n, label),
    removeLabel: (repo, n, label) =>
      of1("removeLabel", n) ? Effect.fail(fail()) : base.removeLabel(repo, n, label),
    stickyComment: (repo, n, body, known) =>
      of1("stickyComment", n) ? Effect.fail(fail()) : base.stickyComment(repo, n, body, known),
  });
};

/** A label write of PR `n` as a commit queues it, placed at GitHub's count now. */
const queue = (run: Run, n: number, change: "add" | "remove", label: string) =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    const after = baselineOf(Effect.runSync(run.gh.service().pullRequest(REPO, pr(n)))) ?? 0;
    yield* store.transaction(
      q.enqueue(
        { pr: n, op: { op: "label", pr: n, change, label }, label: { decided: 0, after } },
        0,
      ),
    );
  });

const pendingOf = (n: number) =>
  Effect.map(
    QueueStore.use((q) => q.labelEffects),
    (es) => es.filter((e) => e.pr === n && Option.isNone(e.settled)).length,
  );

/** `base`, its reads of PR 1 giving a count one more than the events they show. */
const miscounting = (base: GitHub["Service"]): GitHub["Service"] => {
  const off = (pr: PullRequest.PullRequest) =>
    pr.number === 1 ? { ...pr, labelEventCount: pr.labelEvents.length + 1 } : pr;
  return GitHub.of({
    ...base,
    pullRequest: (repo, n) => Effect.map(base.pullRequest(repo, n), off),
    snapshot: (repo, labels) =>
      Effect.map(base.snapshot(repo, labels), (snap) => ({
        ...snap,
        labeled: snap.labeled.map(off),
        failed: snap.failed.map(off),
      })),
  });
};

describe("a PR whose read does not add up", () => {
  it.effect("isUnreadInTheSnapshotAndTheOthersGoOn", () => {
    const run = Run.new(
      new Fake((s) => {
        for (const n of [1, 2]) s.addPr(pr(n));
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const gh = yield* asDecided(miscounting(run.gh.service()), new Reads());
        const snap = yield* gh.snapshot(REPO, LABELS);
        expect(snap.unread).toEqual([1]);
        expect(snap.labeled.map((p) => p.number)).toEqual([1, 2]);
        // Only the PR whose read adds up is counted.
        const counted = yield* QueueStore.use((q) => q.labelReads([1, 2]));
        expect([...counted.keys()]).toEqual([2]);
      }),
      run.layer,
    );
  });

  it.effect("failsItsOwnReadNamingThePrAndCountsNothing", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const reads = new Reads();
        const gh = yield* asDecided(miscounting(run.gh.service()), reads);
        expect(yield* Effect.flip(gh.pullRequest(REPO, pr(1)))).toMatchObject({
          _tag: "GitHubFailed",
          of: 1,
        });
        expect(reads.baseline(pr(1))).toBeUndefined();
        const counted = yield* QueueStore.use((q) => q.labelReads([1]));
        expect([...counted.keys()]).toEqual([]);
      }),
      run.layer,
    );
  });
});

describe("the label view's store failing", () => {
  it.effect("failsTheReadAsGitHubFailingItWould", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const down = QueueStore.of({
          ...q,
          labelEffects: Effect.fail(new StoreError({ message: "down" })),
        });
        const gh = yield* asDecided(run.gh.service(), new Reads()).pipe(
          Effect.provideService(QueueStore, down),
        );
        const reads: ReadonlyArray<Effect.Effect<unknown, GitHubError>> = [
          gh.pullRequest(REPO, pr(1)),
          gh.snapshot(REPO, LABELS),
        ];
        for (const read of reads) {
          const e = yield* Effect.flip(read);
          expect([e._tag, e._tag === "GitHubFailed" && e.reason]).toEqual([
            "GitHubFailed",
            "the label view's read: down",
          ]);
        }
      }),
      run.layer,
    );
  });

  it.effect("failsTheReadWhenWhatItSawCannotBeKept", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const down = QueueStore.of({
          ...q,
          sawLabels: () => Effect.fail(new StoreError({ message: "down" })),
        });
        const gh = yield* asDecided(run.gh.service(), new Reads()).pipe(
          Effect.provideService(QueueStore, down),
        );
        const reads: ReadonlyArray<Effect.Effect<unknown, GitHubError>> = [
          gh.pullRequest(REPO, pr(1)),
          gh.snapshot(REPO, LABELS),
        ];
        for (const read of reads) {
          const e = yield* Effect.flip(read).pipe(Effect.provideService(QueueStore, down));
          expect([e._tag, e._tag === "GitHubFailed" && e.reason]).toEqual([
            "GitHubFailed",
            "the label view's record: down",
          ]);
        }
      }),
      run.layer,
    );
  });
});

describe("a PR's write delivered", () => {
  const CALLS: ReadonlyArray<readonly [string, "add" | "remove" | "comment"]> = [
    ["pullRequest", "add"],
    ["addLabel", "add"],
    ["removeLabel", "remove"],
    ["stickyComment", "comment"],
  ];
  for (const [call, write] of CALLS) {
    for (const [how, fail] of FAILURES) {
      it.effect(`whose_${call}_fails_${how}_holdsBackNoOtherPrs`, () => {
        const run = Run.new(
          new Fake((s) => {
            for (const n of [1, 2]) s.addPr(pr(n));
          }),
        );
        return Effect.provide(
          Effect.gen(function* () {
            const q = yield* QueueStore;
            const store = yield* RepoStore;
            for (const n of [1, 2]) {
              if (write === "comment") {
                yield* seed(
                  store.transaction(
                    q.enqueue({ pr: n, op: { op: "comment", pr: n, body: "said" } }, 0),
                  ),
                );
              } else if (write === "add") yield* seed(queue(run, n, "add", FAILED));
              else yield* seed(queue(run, n, "remove", TRIGGER));
            }
            yield* deliver(REPO, { left: 10 }).pipe(
              Effect.provideService(GitHub, failing(run.gh.service(), [call], fail)),
            );
            const two =
              write === "comment"
                ? run.commentsOn(pr(2))
                : write === "add"
                  ? run.labels(pr(2)).filter((l) => l === FAILED)
                  : run.labels(pr(2)).filter((l) => l === TRIGGER);
            if (how === "rateLimit") {
              // The installation's limit: no write of any PR goes until it lifts.
              expect(run.commentsOn(pr(2)).length + run.labels(pr(2)).length).toBe(1);
              return;
            }
            expect(two).toEqual(write === "remove" ? [] : write === "add" ? [FAILED] : ["said"]);
            if (write === "comment") return;
            // PR 1's label write: settled when GitHub has no such PR, else waiting for its retry;
            // a repo not found is no PR not found.
            expect(yield* pendingOf(1)).toBe(how === "notFound" ? 0 : 1);
          }),
          run.layer,
        );
      });
    }
  }
});

describe("a write delivered", () => {
  // A read behind the write's baseline, or behind a count the queue read of the PR already, may
  // not show a person's change since: the write waits for one that does not lag.
  for (const behind of ["itsBaseline", "aCountTheQueueRead"] as const) {
    it.effect(`waitsWhenItsReadLagsBehind_${behind}`, () => {
      const run = Run.new(new Fake((s) => s.addPr(pr(1))));
      return Effect.provide(
        Effect.gen(function* () {
          const q = yield* QueueStore;
          const store = yield* RepoStore;
          const op = { op: "label", pr: 1, change: "remove", label: TRIGGER } as const;
          const after = behind === "itsBaseline" ? 5 : 1;
          yield* seed(store.transaction(q.enqueue({ pr: 1, op, label: { decided: 0, after } }, 0)));
          if (behind === "aCountTheQueueRead")
            yield* seed(store.transaction(q.sawLabels([[1, 5]], 0)));
          yield* deliver(REPO, { left: 10 });
          expect([run.labels(pr(1)), yield* pendingOf(1)]).toEqual([[TRIGGER], 1]);
        }),
        run.layer,
      );
    });
  }

  it.effect("waitsWhenItsReadDoesNotAddUp", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    return Effect.provide(
      Effect.gen(function* () {
        yield* seed(queue(run, 1, "add", FAILED));
        yield* deliver(REPO, { left: 10 }).pipe(
          Effect.provideService(GitHub, miscounting(run.gh.service())),
        );
        expect(run.labels(pr(1)).includes(FAILED)).toBe(false);
        expect(yield* pendingOf(1)).toBe(1);
      }),
      run.layer,
    );
  });

  // Decided at 1; a person puts the trigger back (2); a bot then makes 25 label changes, so the
  // read's window of 20 starts past the person's event. The delivery reads back to the baseline.
  for (const [person, back] of [
    [true, 25],
    [false, 25],
    [false, 120],
  ] as const) {
    it.effect(`readsBackToItsBaseline_${person ? "opposed" : "unopposed"}_${back}`, () => {
      const run = Run.new(new Fake((s) => s.addPr(pr(1))));
      return Effect.provide(
        Effect.gen(function* () {
          yield* seed(queue(run, 1, "remove", TRIGGER));
          const live = run.gh.state.pr(pr(1));
          if (person) {
            live.labels = [];
            live.labels = [TRIGGER];
          }
          for (let i = 0; i < back; i++)
            live.labels = [
              ...live.labels.filter((l) => l !== "bug"),
              ...(i % 2 === 0 ? ["bug"] : []),
            ];
          yield* deliver(REPO, { left: 10 });
          const left = yield* pendingOf(1);
          if (back > 100) {
            // Past what one read reaches back: it waits, and is not made.
            expect([run.labels(pr(1)).includes(TRIGGER), left]).toEqual([true, 1]);
          } else {
            expect([run.labels(pr(1)).includes(TRIGGER), left]).toEqual([person, person ? 0 : 1]);
          }
        }),
        run.layer,
      );
    });
  }
});

describe("a PR in a lane whose read does not add up", () => {
  it.effect("keepsItsEntryAsItWasUntilAReadAddsUp", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    let hold = true;
    run.review = {
      hold: () => (hold ? Effect.succeedSome({ kind: "reviewing" } as const) : Effect.succeedNone),
    };
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        const inLane = Effect.map(store.loadLane("main"), (l) => l.entries.map((e) => e.number));
        yield* run.tick();
        expect(yield* inLane).toEqual([1]);
        // Free to merge now; but every read of the PR miscounts its label events.
        hold = false;
        run.gh.state.miscounted.set(1, 1_000);
        yield* run.tick();
        yield* run.tick();
        expect(yield* inLane).toEqual([1]);
        expect(run.merged()).toEqual([]);
        // Read right, it goes on.
        run.gh.state.miscounted.delete(1);
        yield* run.tick();
        expect(run.merged()).toEqual([1]);
      }),
      run.layer,
    );
  });
});
