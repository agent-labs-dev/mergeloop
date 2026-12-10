// The redelivery sweep, against a fake GitHub and the workspace's store. The Rust's tests of
// `crates/mergepatrol/src/redeliver.rs` name themselves; the rest are not in the Rust suite.
import { describe, expect, it } from "@effect/vitest";
import { Hooks } from "@mergeloop/github";
import { MAX_DELIVERIES, Redeliveries } from "@mergeloop/workspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import { TestClock } from "effect/testing";
import { appLayer } from "../../github/test/support/app.ts";
import { answeredBy, type Call, type Scripted } from "../../github/test/support/fake.ts";
import { exec, Services, T0 } from "../../workspace/test/support.ts";
import {
  KEEP_MS,
  REDELIVER_LIMIT,
  RUN_BUDGET,
  SWEEP_PAGES,
  sweep,
  sweepWith,
} from "../src/redeliver.ts";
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

  // Differs from the Rust on purpose: the review's case, forty old deliveries GitHub answers 404
  // for and five newer ones it takes. The Rust asked for the forty first every run, for three
  // days, and never for the five. Here a 404 is a try and goes to the back: the five go in the
  // second run, and each is asked three times at most, then given up. This fake never lists the
  // redeliveries GitHub took, so the five go three times too: 135 requests in all, then none.
  it.effect("aDeliveryGitHubSaysItNoLongerHasIsATryAndGoesToTheBack", () => {
    const n = REDELIVER_LIMIT + 5;
    const listed: Array<D> = [];
    for (let id = n; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const gh = github(
      () => listed,
      (id) => (id <= REDELIVER_LIMIT ? [404, "", '{"message":"Not Found"}'] : [202, "", "{}"]),
    );
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const first = yield* run(gh);
      expect(first.report.gone).toBe(REDELIVER_LIMIT);
      yield* TestClock.setTime(T0 + 60_000);
      const second = yield* run(gh);
      expect(second.sent.slice(0, 5)).toEqual([41, 42, 43, 44, 45]);
      expect(second.report.redelivered).toBe(5);
      for (let i = 2; i < 8; i++) {
        yield* TestClock.setTime(T0 + i * 60_000);
        yield* run(gh);
      }
      expect(gh.posted().length).toBe(3 * n);
      expect((yield* run(gh)).sent).toEqual([]);
    }).pipe(Effect.provide(gh.layer));
  });

  // More since the last seen than `SWEEP_PAGES` pages: the run says so, moves the last seen to
  // the newest, and what it did not reach is never looked at. As in the Rust, at 10 pages and
  // silently; here at 50, and said.
  it.effect("aRunCappedBeforeTheLastSeenSaysSo", () => {
    const listed: Array<D> = [];
    for (let id = SWEEP_PAGES * 100 + 1000; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const gh = github(() => listed);
    const logged: Array<string> = [];
    const capture = Logger.make((o) => {
      logged.push(JSON.stringify([o.message, o.fiber.getRef(References.CurrentLogAnnotations)]));
    });
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1, guid: "g1", delivered: true }], 0, 10));
      const first = yield* run(gh);
      expect([first.report.listed, first.report.capped]).toEqual([SWEEP_PAGES * 100, true]);
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.some(SWEEP_PAGES * 100 + 1000));
      expect(logged.some((l) => l.includes("page cap") && l.includes(`"oldestListed":1001`))).toBe(
        true,
      );
      // The next run lists one page, from the newest down to the last seen.
      const before = gh.calls.length;
      const second = yield* run(gh);
      expect(second.report.capped).toBe(false);
      expect(gh.calls.slice(before).filter((c) => c.method === "GET").length).toBe(1);
    }).pipe(Effect.provide(Layer.merge(gh.layer, Logger.layer([capture]))));
  });

  // A pending row past GitHub's three days is pruned before the run asks for anything.
  it.effect("aRowPastThreeDaysIsNeverAskedForAgain", () => {
    const gh = github(
      () => [],
      () => [422, "", "{}"],
    );
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1, guid: "a", delivered: false }], T0, 10));
      yield* TestClock.setTime(T0 + KEEP_MS + 1);
      const report = (yield* run(gh)).report;
      expect([report.pruned, report.refused]).toEqual([1, 0]);
      expect(gh.posted()).toEqual([]);
    }).pipe(Effect.provide(gh.layer));
  });

  // The budget stops a run in its listing: the last seen stays, nothing is taken in.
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
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.some(1));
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
    const logged: Array<string> = [];
    const capture = Logger.make((o) => {
      logged.push(String(o.message));
    });
    const layer = Layer.mergeAll(
      hooks,
      Services,
      WebhookSecret.layerOf(Option.some("hush")),
      Logger.layer([capture]),
    );
    expect(page.calls).toEqual([]);
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      const report = yield* sweep;
      // It stops at the one the budget cut off: no redelivery is begun past it.
      expect(logged.filter((l) => l.includes("redelivering a failed webhook")).length).toBe(17);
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
  it.effect("aListingPastWhatOneTakeTakesIsTakenInParts", () => {
    const listed: Array<D> = [];
    for (let id = MAX_DELIVERIES + 1; id >= 1; id--)
      listed.push([id, `g${id}`, id === 1 ? 500 : 204]);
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
      expect(report.listed).toBe(MAX_DELIVERIES + 1);
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.some(MAX_DELIVERIES + 1));
      // The oldest part's failure is taken in, and asked for.
      expect(one.calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual([
        "/app/hook/deliveries/1/attempts",
      ]);
    }).pipe(Effect.provide(layer));
  });
  // A listing taken in as one operation: a delivery failing its third try, then succeeding in
  // the newer part of a listing past one take, is not given up by the older part alone.
  it.effect("aListingInPartsIsDecidedWhole", () => {
    let listed: ReadonlyArray<D> = [[1, "g-ok", 500]];
    const gh = github(() => listed);
    return Effect.gen(function* () {
      yield* TestClock.setTime(T0);
      yield* run(gh);
      listed = [[2, "g-ok", 500], ...listed];
      yield* run(gh);
      listed = [[3, "g-ok", 500], ...listed];
      yield* run(gh);
      const next: Array<D> = [];
      for (let id = 1203; id >= 4; id--) next.push([id, id === 1100 ? "g-ok" : `f${id}`, 204]);
      listed = [...next, ...listed];
      const report = (yield* run(gh)).report;
      expect(report.gaveUp).toEqual([]);
      expect(yield* exec("SELECT guid FROM redeliveries WHERE guid = 'g-ok'")).toEqual([]);
    }).pipe(Effect.provide(gh.layer));
  });
  // The run's bounds are numbers in the contract: stated here as numbers.
  it("theRunsBoundsAreFifty100AndForty", () => {
    expect([SWEEP_PAGES, RUN_BUDGET, REDELIVER_LIMIT]).toEqual([50, 100, 40]);
  });

  // A run cut short by a rate limit among its redeliveries says more are pending.
  it.effect("aRunCutShortSaysMoreArePending", () => {
    const gh = github(
      () => [
        [2, "b", 500],
        [1, "a", 500],
      ],
      (id) => (id === 1 ? [429, "retry-after: 60\r\n", ""] : [202, "", "{}"]),
    );
    return Effect.gen(function* () {
      const report = (yield* run(gh)).report;
      expect(Option.isSome(report.rateLimitedUntil)).toBe(true);
      expect(report.more).toBe(true);
    }).pipe(Effect.provide(gh.layer));
  });
});
