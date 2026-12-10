// The redelivery sweep, against a fake GitHub and the workspace's store. The Rust's tests of
// `crates/mergepatrol/src/redeliver.rs` name themselves; the rest are not in the Rust suite.
import { describe, expect, it } from "@effect/vitest";
import { Hooks } from "@mergeloop/github";
import { MAX_DELIVERIES, Redeliveries } from "@mergeloop/workspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { appLayer } from "../../github/test/support/app.ts";
import { answeredBy, type Call, type Scripted } from "../../github/test/support/fake.ts";
import { Services, T0 } from "../../workspace/test/support.ts";
import { KEEP_MS, REDELIVER_LIMIT, RUN_BUDGET, sweep, sweepWith } from "../src/redeliver.ts";
import { WebhookSecret } from "../src/WebhookSecret.ts";

type D = readonly [id: number, guid: string, status: number];

/**
 * A GitHub whose deliveries are `pages()`, newest first, 100 a page, and whose answer to a
 * redelivery of `id` is `redeliver(id)`.
 */
const github = (
  pages: () => ReadonlyArray<D>,
  redeliver: (id: number) => Scripted = () => [202, "", "{}"],
  listing: () => Scripted | undefined = () => undefined,
) => {
  const fake = answeredBy((call: Call): Scripted => {
    const attempt = /^\/app\/hook\/deliveries\/(\d+)\/attempts$/.exec(call.path);
    if (call.method === "POST" && attempt) return redeliver(Number(attempt[1]));
    if (call.method === "GET" && call.path.startsWith("/app/hook/deliveries?per_page=100")) {
      const instead = listing();
      if (instead !== undefined) return instead;
      const page = Number(/cursor=(\d+)/.exec(call.path)?.[1] ?? 0);
      const all = pages();
      const rows = all.slice(page * 100, page * 100 + 100);
      const more = all.length > (page + 1) * 100;
      const link = more
        ? `link: <https://api.github.com/app/hook/deliveries?per_page=100&cursor=${page + 1}>; rel="next"\r\n`
        : "";
      return [
        200,
        link,
        JSON.stringify(
          rows.map(([id, guid, status_code]) => ({ id, guid, status_code, event: "push" })),
        ),
      ];
    }
    throw new Error(`no answer for ${call.method} ${call.path}`);
  });
  const hooks = Hooks.layer.pipe(Layer.provide(appLayer(fake.http)), Layer.provide(fake.http));
  const layer = Layer.mergeAll(hooks, Services, WebhookSecret.layerOf(Option.some("hush")));
  const posted = () =>
    fake.calls.filter((c) => c.method === "POST").map((c) => Number(c.path.split("/")[4]));
  return { layer, calls: fake.calls, posted };
};

/** The ids a run asked GitHub to send again. */
const run = (gh: ReturnType<typeof github>) =>
  Effect.gen(function* () {
    const before = gh.posted().length;
    const report = yield* sweep;
    return { report, sent: gh.posted().slice(before) };
  });

describe("sweep", () => {
  // Rust: `a_failed_delivery_goes_again_until_it_succeeds`.
  it.effect("aFailedDeliveryGoesAgainUntilItSucceeds", () => {
    let listed: ReadonlyArray<D> = [];
    const gh = github(() => listed);
    return Effect.gen(function* () {
      // Newest first: `b` failed, then succeeded on its own redelivery.
      listed = [
        [4, "b", 204],
        [3, "c", 0],
        [2, "b", 502],
        [1, "a", 500],
      ];
      expect((yield* run(gh)).sent).toEqual([1, 3]);
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.some(4));
      // `a`'s redelivery succeeds, `c`'s fails again.
      listed = [[6, "a", 204], [5, "c", 503], ...listed];
      expect((yield* run(gh)).sent).toEqual([5]);
      expect((yield* run(gh)).sent).toEqual([5]);
      // Three tries at most.
      const third = yield* run(gh);
      expect(third.sent).toEqual([]);
      expect(third.report.gaveUp).toEqual(["c"]);
      // The last try's failure shows late.
      listed = [[7, "c", 502], ...listed];
      expect((yield* run(gh)).sent).toEqual([]);
    }).pipe(Effect.provide(gh.layer));
  });

  // Rust: `a_redelivery_github_did_not_take_is_no_try`.
  it.effect("aRedeliveryGithubDidNotTakeIsNoTry", () => {
    const gh = github(
      () => [
        [2, "b", 500],
        [1, "a", 500],
      ],
      // GitHub refuses `a`'s, and takes `b`'s.
      (id) => (id === 1 ? [422, "", '{"message":"no"}'] : [202, "", "{}"]),
    );
    return Effect.gen(function* () {
      for (let i = 0; i < 3; i++) {
        const { report, sent } = yield* run(gh);
        expect(sent).toEqual([1, 2]);
        expect([report.redelivered, report.refused]).toEqual([1, 1]);
      }
      expect((yield* run(gh)).sent).toEqual([1]);
    }).pipe(Effect.provide(gh.layer));
  });

  it.effect("withoutASecretNothingRuns", () => {
    const gh = github(() => [[1, "a", 500]]);
    return Effect.gen(function* () {
      const report = yield* sweep.pipe(Effect.provide(WebhookSecret.layerOf(Option.none())));
      expect(report.off).toBe(true);
      expect(gh.calls).toEqual([]);
    }).pipe(Effect.provide(gh.layer));
  });

  // A rate limit on the listing takes nothing in: the cursor stays, and the next run reads the
  // same deliveries.
  it.effect("aRateLimitedListingLeavesItsPlace", () => {
    let limited = true;
    const gh = github(
      () => [[1, "a", 500]],
      () => [202, "", "{}"],
      () => (limited ? [429, "retry-after: 60\r\n", ""] : undefined),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const first = yield* sweep;
      expect(Option.map(first.rateLimitedUntil, DateTime.toEpochMillis)).toEqual(
        Option.some(T0 + 60_000),
      );
      expect(gh.calls.length).toBe(1);
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.none());
      limited = false;
      expect((yield* run(gh)).sent).toEqual([1]);
    }).pipe(Effect.provide(gh.layer));
  });

  // A rate limit among the redeliveries stops the run there: those not asked for stay pending.
  it.effect("aRateLimitedRedeliveryLeavesTheRestPending", () => {
    let limitOn: number | undefined = 2;
    const gh = github(
      () => [
        [3, "c", 500],
        [2, "b", 500],
        [1, "a", 500],
      ],
      (id) =>
        id === limitOn
          ? [403, "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1\r\n", "{}"]
          : [202, "", "{}"],
    );
    return Effect.gen(function* () {
      const first = yield* run(gh);
      expect(first.sent).toEqual([1, 2]);
      expect(first.report.redelivered).toBe(1);
      expect(Option.isSome(first.report.rateLimitedUntil)).toBe(true);
      limitOn = undefined;
      // `a` was taken once: it goes again, with `b` and `c`.
      expect((yield* run(gh)).sent).toEqual([1, 2, 3]);
    }).pipe(Effect.provide(gh.layer));
  });

  // A run asks for `REDELIVER_LIMIT` at most, never attempted first; the next run the rest.
  // Differs from the Rust on purpose: a refusal (here 422) counts no try, as in the Rust, but goes
  // to the back, so the next run reaches the pending the first did not.
  it.effect("aRunAsksForItsLimitAndTheNextTheRestThenTheRefused", () => {
    const n = REDELIVER_LIMIT + 5;
    const listed: Array<D> = [];
    for (let id = n; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const gh = github(
      () => listed,
      () => [422, "", '{"message":"no"}'],
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const first = yield* run(gh);
      expect(first.sent).toEqual(Array.from({ length: REDELIVER_LIMIT }, (_, i) => i + 1));
      expect(first.report.more).toBe(true);
      expect([first.report.refused, first.report.gone]).toEqual([REDELIVER_LIMIT, 0]);
      expect(first.report.listed).toBe(n);
      yield* TestClock.setTime(T0 + 60_000);
      const second = yield* run(gh);
      expect(second.sent.slice(0, 6)).toEqual([41, 42, 43, 44, 45, 1]);
      expect(second.sent.length).toBe(REDELIVER_LIMIT);
    }).pipe(Effect.provide(gh.layer));
  });

  // Differs from the Rust on purpose: GitHub's 404 is the delivery gone, given up at once. The
  // review's case: forty old deliveries GitHub no longer has, five newer ones it takes. The Rust
  // asked for the forty first every run, for three days, and never for the five.
  it.effect("aDeliveryGitHubNoLongerHasIsGivenUpAtOnce", () => {
    const n = REDELIVER_LIMIT + 5;
    const listed: Array<D> = [];
    for (let id = n; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const gh = github(
      () => listed,
      (id) => (id <= REDELIVER_LIMIT ? [404, "", '{"message":"Not Found"}'] : [202, "", "{}"]),
    );
    return Effect.gen(function* () {
      const first = yield* run(gh);
      expect(first.report.gone).toBe(REDELIVER_LIMIT);
      const second = yield* run(gh);
      expect(second.sent).toEqual([41, 42, 43, 44, 45]);
      expect(second.report.redelivered).toBe(5);
      // Over four runs, 45 requests to redeliver, not 160.
      yield* run(gh);
      yield* run(gh);
      expect(gh.posted().length).toBeLessThan(4 * REDELIVER_LIMIT);
    }).pipe(Effect.provide(gh.layer));
  });

  // Differs from the Rust on purpose: more since the last seen than one run lists. The Rust
  // jumped to the newest and never saw the older ones; here the next run goes on from where the
  // first stopped, until it meets the last seen.
  it.effect("aRunKeepsItsPlacePastItsPages", () => {
    const listed: Array<D> = [];
    // Seen up to 1000; then 1500 more, the older 500 of them failed.
    for (let id = 2500; id >= 1; id--)
      listed.push([id, `g${id}`, id > 1000 && id <= 1500 ? 500 : 204]);
    const gh = github(() => listed);
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1000, guid: "g1000", delivered: true }], 0, 10));
      const first = yield* run(gh);
      expect([first.report.listed, first.report.catchingUp]).toEqual([1000, true]);
      expect(yield* Redeliveries.use((r) => r.place)).toEqual({
        last: Option.some(1000),
        catchUp: Option.some({ top: 2500, next: "/app/hook/deliveries?per_page=100&cursor=10" }),
      });
      const second = yield* run(gh);
      expect([second.report.listed, second.report.catchingUp]).toEqual([500, false]);
      expect(yield* Redeliveries.use((r) => r.place)).toEqual({
        last: Option.some(2500),
        catchUp: Option.none(),
      });
      // The failed ones the Rust never saw are asked for.
      expect(second.sent).toEqual(Array.from({ length: REDELIVER_LIMIT }, (_, i) => 1001 + i));
      // And the next run lists from the newest down to 2500 only.
      const before = gh.calls.length;
      yield* run(gh);
      expect(gh.calls.slice(before).filter((c) => c.method === "GET").length).toBe(1);
    }).pipe(Effect.provide(gh.layer));
  });

  // A rate limit in a catch-up leaves its place: the next run goes on from the same page.
  it.effect("aRateLimitedCatchUpLeavesItsPlace", () => {
    let limited = false;
    const listed: Array<D> = [];
    for (let id = 2500; id >= 1; id--) listed.push([id, `g${id}`, 204]);
    const gh = github(
      () => listed,
      () => [202, "", "{}"],
      () => (limited ? [429, "retry-after: 60\r\n", ""] : undefined),
    );
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1000, guid: "g1000", delivered: true }], 0, 10));
      yield* run(gh);
      const place = yield* Redeliveries.use((r) => r.place);
      limited = true;
      expect(Option.isSome((yield* run(gh)).report.rateLimitedUntil)).toBe(true);
      expect(yield* Redeliveries.use((r) => r.place)).toEqual(place);
      limited = false;
      yield* run(gh);
      expect((yield* Redeliveries.use((r) => r.place)).last).toEqual(Option.some(2500));
    }).pipe(Effect.provide(gh.layer));
  });

  // The budget stops a run in its listing: the place stays, nothing is taken in.
  it.effect("aRunStopsAtItsBudgetInTheListing", () => {
    const listed: Array<D> = [];
    for (let id = 2500; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const gh = github(() => listed);
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1, guid: "g1", delivered: true }], 0, 10));
      const report = yield* sweepWith({ budget: 3 });
      expect(report.budgetSpent).toBe(true);
      expect(gh.calls.length).toBe(3);
      expect(report.listed).toBe(0);
      expect(yield* Redeliveries.use((r) => r.place)).toEqual({
        last: Option.some(1),
        catchUp: Option.none(),
      });
    }).pipe(Effect.provide(gh.layer));
  });

  // The budget stops a run among its redeliveries, each here 6 requests through 5 redirects:
  // those not asked for stay pending, untried.
  it.effect("aRunStopsAtItsBudgetAmongItsRedeliveries", () => {
    const listed: Array<D> = [];
    for (let id = REDELIVER_LIMIT; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const page = github(() => listed);
    const fake = answeredBy((call): Scripted => {
      const m = /^\/(?:h(\d)\/)?app\/hook\/deliveries\/(\d+)\/attempts$/.exec(call.path);
      if (call.method === "POST" && m) {
        const hop = Number(m[1] ?? 0);
        return hop < 5
          ? [
              307,
              `location: https://api.github.com/h${hop + 1}/app/hook/deliveries/${m[2]}/attempts\r\n`,
              "",
            ]
          : [202, "", "{}"];
      }
      return [
        200,
        "",
        JSON.stringify(
          listed.map(([id, guid, status_code]) => ({ id, guid, status_code, event: "push" })),
        ),
      ];
    });
    const hooks = Hooks.layer.pipe(Layer.provide(appLayer(fake.http)), Layer.provide(fake.http));
    const layer = Layer.mergeAll(hooks, Services, WebhookSecret.layerOf(Option.some("hush")));
    expect(page.calls).toEqual([]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const report = yield* sweep;
      expect(report.budgetSpent).toBe(true);
      expect(fake.calls.length).toBe(RUN_BUDGET);
      // One request to list, then 6 a redelivery: 16 taken, the 17th cut off by the budget.
      expect(report.redelivered).toBe(16);
      expect([report.refused, report.gone]).toEqual([0, 0]);
      const next = yield* Redeliveries.use((r) => r.take([], T0, 1000));
      expect(next.redeliver.map((d) => d.id).slice(0, 3)).toEqual([17, 18, 19]);
    }).pipe(Effect.provide(layer));
  });

  // A listing GitHub refuses fails the run, and takes nothing in.
  it.effect("aRefusedListingFailsTheRun", () => {
    const fake = answeredBy((): Scripted => [401, "", '{"message":"Bad credentials"}']);
    const hooks = Hooks.layer.pipe(Layer.provide(appLayer(fake.http)), Layer.provide(fake.http));
    const layer = Layer.mergeAll(hooks, Services, WebhookSecret.layerOf(Option.some("hush")));
    return Effect.gen(function* () {
      const e = yield* Effect.flip(sweep);
      expect(e._tag).toBe("SweepFailed");
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.none());
    }).pipe(Effect.provide(layer));
  });

  // A delivery GitHub keeps refusing is pruned once untouched three days: a refusal keeps its age.
  it.effect("aPendingDeliveryUntouchedThreeDaysIsPruned", () => {
    const gh = github(
      () => [],
      () => [422, "", "{}"],
    );
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1, guid: "a", delivered: false }], T0, 10));
      yield* TestClock.setTime(T0 + KEEP_MS);
      const kept = yield* run(gh);
      expect([kept.sent, kept.report.pruned]).toEqual([[1], 0]);
      yield* TestClock.setTime(T0 + KEEP_MS + 1);
      const pruned = yield* run(gh);
      expect(pruned.report.pruned).toBe(1);
      expect((yield* run(gh)).sent).toEqual([]);
    }).pipe(Effect.provide(gh.layer));
  });
  // Mutation pass: a listing past what one take takes in is cut to its newest, not refused.
  it.effect("aListingPastWhatATakeTakesIsCut", () => {
    const listed: Array<D> = [];
    for (let id = MAX_DELIVERIES + 1; id >= 1; id--) listed.push([id, `g${id}`, 204]);
    const one = answeredBy(
      (): Scripted => [
        200,
        "",
        JSON.stringify(
          listed.map(([id, guid, status_code]) => ({ id, guid, status_code, event: "push" })),
        ),
      ],
    );
    const hooks = Hooks.layer.pipe(Layer.provide(appLayer(one.http)), Layer.provide(one.http));
    const layer = Layer.mergeAll(hooks, Services, WebhookSecret.layerOf(Option.some("hush")));
    return Effect.gen(function* () {
      const report = yield* sweep;
      expect(report.listed).toBe(MAX_DELIVERIES);
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.some(MAX_DELIVERIES + 1));
    }).pipe(Effect.provide(layer));
  });
});
