// The redelivery sweep, against a fake GitHub and the workspace's store. The Rust's tests of
// `crates/mergepatrol/src/redeliver.rs` name themselves; the rest are not in the Rust suite.
import { describe, expect, it } from "@effect/vitest";
import { Hooks } from "@mergeloop/github";
import { MAX_DELIVERIES, Redeliveries } from "@mergeloop/workspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { appLayer } from "../../github/test/support/app.ts";
import { answeredBy, type Call, type Scripted } from "../../github/test/support/fake.ts";
import { Services, T0 } from "../../workspace/test/support.ts";
import { KEEP_MS, REDELIVER_LIMIT, RUN_BUDGET, sweep } from "../src/redeliver.ts";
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

  // A run asks for `REDELIVER_LIMIT` at most, oldest first; the next run the rest.
  it.effect("aRunAsksForItsLimitAndTheNextTheRest", () => {
    const n = REDELIVER_LIMIT + 5;
    const listed: Array<D> = [];
    for (let id = n; id >= 1; id--) listed.push([id, `g${id}`, 500]);
    const gh = github(
      () => listed,
      () => [404, "", '{"message":"Not Found"}'],
    );
    return Effect.gen(function* () {
      const first = yield* run(gh);
      expect(first.sent).toEqual(Array.from({ length: REDELIVER_LIMIT }, (_, i) => i + 1));
      expect(first.report.more).toBe(true);
      // GitHub's 404 is a refusal: no try counted, and the run goes on to the next.
      expect(first.report.refused).toBe(REDELIVER_LIMIT);
      expect(first.report.listed).toBe(n);
      const second = yield* run(gh);
      expect(second.sent.slice(0, 3)).toEqual([1, 2, 3]);
      expect(gh.calls.length).toBeLessThanOrEqual(2 * RUN_BUDGET);
    }).pipe(Effect.provide(gh.layer));
  });

  // The budget stops a run whatever GitHub answers: here each page is reached through 5
  // redirects, and fails 4 times before it answers, 30 requests a page.
  it.effect("aRunStopsAtItsBudget", () => {
    const attempts = new Map<string, number>();
    const fake = answeredBy((call): Scripted => {
      const m = /^\/(?:h(\d)\/)?app\/hook\/deliveries\?per_page=100(?:&cursor=(\d+))?$/.exec(
        call.path,
      );
      if (call.method !== "GET" || !m) throw new Error(call.path);
      const hop = Number(m[1] ?? 0);
      const page = Number(m[2] ?? 0);
      const rest = `app/hook/deliveries?per_page=100${page === 0 ? "" : `&cursor=${page}`}`;
      if (hop < 5) return [307, `location: https://api.github.com/h${hop + 1}/${rest}\r\n`, ""];
      const n = (attempts.get(rest) ?? 0) + 1;
      attempts.set(rest, n);
      if (n < 5) return [503, "", ""];
      const id = 1000 - page;
      return [
        200,
        `link: <https://api.github.com/app/hook/deliveries?per_page=100&cursor=${page + 1}>; rel="next"\r\n`,
        JSON.stringify([{ id, guid: `g${id}`, status_code: 500, event: "push" }]),
      ];
    });
    const hooks = Hooks.layer.pipe(Layer.provide(appLayer(fake.http)), Layer.provide(fake.http));
    const layer = Layer.mergeAll(hooks, Services, WebhookSecret.layerOf(Option.some("hush")));
    return Effect.gen(function* () {
      yield* Redeliveries.use((r) => r.take([{ id: 1, guid: "a", delivered: true }], 0, 10));
      const fiber = yield* Effect.forkChild(sweep);
      while (fiber.pollUnsafe() === undefined) {
        yield* TestClock.adjust("1 minute");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
      }
      const report = yield* Fiber.join(fiber);
      expect(report.budgetSpent).toBe(true);
      expect(fake.calls.length).toBe(RUN_BUDGET);
      // Nothing taken in: the next run lists from the same place.
      expect(report.listed).toBe(0);
      expect(yield* Redeliveries.use((r) => r.last)).toEqual(Option.some(1));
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

  // A delivery GitHub no longer has is pruned once untouched three days.
  it.effect("aPendingDeliveryUntouchedThreeDaysIsPruned", () => {
    const gh = github(
      () => [],
      () => [404, "", "{}"],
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
