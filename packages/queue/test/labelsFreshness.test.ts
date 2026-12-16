// One rule for every read of a PR's label history (`Labels.fresh`): a read behind what the queue
// has seen of the PR decides nothing. Generated: at each read site, each way of being behind, with
// a person's opposing event that only a fresh read shows. No write is made over the person; the
// write waits (its try failed: requests were made for it), and the next fresh read retires it, or
// settles it.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoConfig } from "@mergeloop/core";
import { GitHub, GitHubFailed, GitHubNotFound, type PullRequest } from "@mergeloop/github";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { asDecided, Reads } from "../src/Labels.ts";
import { deliver } from "../src/Outbox.ts";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

const pr = 1 as PrNumber;
const LABELS = {
  trigger: TRIGGER,
  priority: "mergeloop:priority",
  failed: FAILED,
} as RepoConfig.Labels;

/** How a read is behind: below the write's baseline, below the stored count, below a count read
 * before it in the same delivery, or not adding up. */
const BEHIND = ["baseline", "stored", "earlier", "unplaced"] as const;
type Behind = (typeof BEHIND)[number];

/**
 * PR 1 labeled (1 event); the queue decides to take the trigger off (baseline 1); a person takes
 * it off and puts it back (an opposing event, index 2); and with `busy`, a bot makes 25 more label
 * changes, so a read's last 20 no longer show the person's.
 */
const setUp = (run: Run, busy: boolean) =>
  Effect.gen(function* () {
    const q = yield* QueueStore;
    const store = yield* RepoStore;
    const op = { op: "label", pr, change: "remove", label: TRIGGER } as const;
    yield* seed(store.transaction(q.enqueue({ pr, op, label: { decided: 0, after: 1 } }, 0)));
    const live = run.gh.state.pr(pr);
    const early = yield* run.gh.service().labelHistory(REPO, pr, 100);
    live.labels = [];
    live.labels = [TRIGGER];
    if (busy) {
      for (let i = 0; i < 25; i++) live.labels = [TRIGGER, ...(i % 2 === 0 ? ["bug"] : [])];
    }
    return early;
  });

/** A history that is behind, as `how` says, from `early` (the PR's history before the person). */
const behind = (how: Behind, early: PullRequest.LabelHistory): PullRequest.LabelHistory =>
  how === "baseline"
    ? { labelEvents: [], labelEventCount: 0 }
    : how === "unplaced"
      ? { labelEvents: early.labelEvents, labelEventCount: (early.labelEventCount ?? 0) + 5 }
      : early;

const pending = Effect.flatMap(QueueStore, (q) => q.outbox(10));

describe("a write's delivery on a read behind what the queue saw", () => {
  for (const site of ["firstRead", "longerRead"] as const) {
    for (const how of BEHIND) {
      // The first read has nothing read before it in the delivery.
      if (site === "firstRead" && how === "earlier") continue;
      it.effect(`waitsOn_${site}_behind_${how}_andIsRetiredByAFreshOne`, () => {
        const run = Run.new(new Fake((s) => s.addPr(pr)));
        return Effect.provide(
          Effect.gen(function* () {
            const q = yield* QueueStore;
            const store = yield* RepoStore;
            const early = yield* setUp(run, site === "longerRead");
            const base = run.gh.service();
            const current = yield* base.pullRequest(REPO, pr);
            if (how === "stored") {
              yield* seed(store.transaction(q.sawLabels([[pr, current.labelEventCount ?? 0]], 0)));
            }
            const stale = behind(how, early);
            let lookedBack = 0;
            const gh = GitHub.of({
              ...base,
              pullRequest: (repo, n) =>
                site === "firstRead"
                  ? Effect.map(base.pullRequest(repo, n), (p) => ({ ...p, ...stale }))
                  : base.pullRequest(repo, n),
              labelHistory: (repo, n, last) => {
                lookedBack += 1;
                return site === "longerRead"
                  ? Effect.succeed(stale)
                  : base.labelHistory(repo, n, last);
              },
            });
            const before = yield* pending;
            yield* deliver(REPO, { left: 10 }).pipe(Effect.provideService(GitHub, gh));
            // Not made over the person: it waits, a try failed. A first read that is behind asks
            // for no longer one.
            expect(run.labels(pr)).toContain(TRIGGER);
            expect(lookedBack).toBe(site === "longerRead" ? 1 : 0);
            const after = yield* pending;
            expect(after.map((o) => [o.seq, o.attempts])).toEqual(
              before.map((o) => [o.seq, o.attempts + 1]),
            );
            // A fresh read later shows the person's event: retired, the label theirs.
            yield* TestClock.adjust(Duration.minutes(1));
            yield* deliver(REPO, { left: 10 });
            expect(run.labels(pr)).toContain(TRIGGER);
            expect(yield* pending).toEqual([]);
          }),
          run.layer,
        );
      });
    }
  }
});

describe("the view's reads behind what the queue saw", () => {
  for (const site of ["snapshot", "pullRequest"] as const) {
    for (const how of ["stored", "unplaced"] as const) {
      it.effect(`${site}_behind_${how}_settlesAndCountsNothing`, () => {
        const run = Run.new(
          new Fake((s) => {
            s.addPr(pr);
            s.repoLabels = [TRIGGER, FAILED, "mergeloop:priority"];
          }),
        );
        return Effect.provide(
          Effect.gen(function* () {
            const q = yield* QueueStore;
            const store = yield* RepoStore;
            const early = yield* setUp(run, false);
            const base = run.gh.service();
            // Behind the stored count, yet showing the person's change: it still settles nothing.
            const mid = yield* base.labelHistory(REPO, pr, 100);
            const live = run.gh.state.pr(pr);
            live.labels = [TRIGGER, "bug"];
            live.labels = [TRIGGER];
            const current = yield* base.pullRequest(REPO, pr);
            const known = current.labelEventCount ?? 0;
            if (how === "stored") yield* seed(store.transaction(q.sawLabels([[pr, known]], 0)));
            const stale = how === "stored" ? mid : behind(how, early);
            const lagging = GitHub.of({
              ...base,
              pullRequest: (repo, n) =>
                Effect.map(base.pullRequest(repo, n), (p) => ({ ...p, ...stale })),
              snapshot: (repo, labels) =>
                Effect.map(base.snapshot(repo, labels), (s) => ({
                  ...s,
                  labeled: s.labeled.map((p) => ({ ...p, ...stale })),
                })),
            });
            const read = (gh: GitHub["Service"]) =>
              site === "snapshot"
                ? Effect.map(gh.snapshot(REPO, LABELS), (s) => s.unread ?? [])
                : Effect.as(gh.pullRequest(REPO, pr), []);
            const reads = new Reads();
            const staleView = yield* asDecided(lagging, reads);
            // On its own, a read that is not fresh fails, naming the PR; in a snapshot, it is unread.
            const stale_ =
              site === "snapshot"
                ? yield* read(staleView)
                : yield* Effect.as(
                    Effect.tap(Effect.flip(staleView.pullRequest(REPO, pr)), (e) =>
                      Effect.sync(() => expect(e).toMatchObject({ of: pr })),
                    ),
                    [],
                  );
            if (site === "snapshot") expect(stale_).toEqual([pr]);
            // The count the queue stored is what a write decided now stands on.
            expect(reads.baseline(pr)).toBe(how === "stored" ? known : undefined);
            const [w] = yield* q.labelEffects;
            expect(Option.isNone(w?.settled ?? Option.some(0))).toBe(true);
            expect((yield* q.labelReads([pr])).get(pr) ?? 0).toBe(how === "stored" ? known : 0);
            // Read fresh: the person's later change settles the write.
            yield* read(yield* asDecided(base, new Reads()));
            const [settled] = yield* q.labelEffects;
            expect(Option.isSome(settled?.settled ?? Option.none())).toBe(true);
          }),
          run.layer,
        );
      });
    }
  }
});

describe("a delivery's read that fails", () => {
  // A request was made for the write and failed: it waits, a try counted, and is not made.
  for (const call of ["pullRequest", "labelHistory"] as const) {
    for (const how of ["serverError", "repoNotFound"] as const) {
      it.effect(`at_${call}_${how}_isATryThatWaits`, () => {
        const run = Run.new(new Fake((s) => s.addPr(pr)));
        return Effect.provide(
          Effect.gen(function* () {
            yield* setUp(run, call === "labelHistory");
            const fail = () =>
              how === "serverError"
                ? new GitHubFailed({ reason: "502 Bad Gateway" })
                : new GitHubNotFound({ what: "repo o/r" });
            const gh = GitHub.of({
              ...run.gh.service(),
              [call]: () => Effect.fail(fail()),
            } as GitHub["Service"]);
            const before = yield* pending;
            yield* deliver(REPO, { left: 10 }).pipe(Effect.provideService(GitHub, gh));
            const after = yield* pending;
            expect(after.map((o) => [o.seq, o.attempts])).toEqual(
              before.map((o) => [o.seq, o.attempts + 1]),
            );
            expect(run.labels(pr)).toContain(TRIGGER);
          }),
          run.layer,
        );
      });
    }
  }
});
