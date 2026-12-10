// `Hooks`: the App webhook's deliveries, from `crates/github/src/app.rs`. Its Rust test is
// `the_deliveries_stop_at_the_last_one_seen`; the rest are not in the Rust suite and say so.
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { delivered, Hooks, MAX_DELIVERY_PAGES } from "../src/hooks/Hooks.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { appLayer } from "./support/app.ts";
import { type Scripted, scripted } from "./support/fake.ts";

const hooks = (responses: ReadonlyArray<Scripted>) => {
  const { http, calls } = scripted(responses);
  const layer = Hooks.layer.pipe(Layer.provide(appLayer(http)), Layer.provide(http));
  return { layer, calls, lines: () => calls.map((c) => `${c.method} ${c.path}`) };
};

const row = (id: number, guid: string, status: number) =>
  `{"id":${id},"guid":"${guid}","status_code":${status},"event":"push","delivered_at":"x","redelivery":false}`;
const page = (...rows: ReadonlyArray<string>) => `[${rows.join(",")}]`;
const next = (cursor: string) =>
  `link: <https://api.github.com/app/hook/deliveries?per_page=100&cursor=${cursor}>; rel="next"\r\n`;

describe("Hooks", () => {
  // Rust: `the_deliveries_stop_at_the_last_one_seen`.
  it.effect("theDeliveriesStopAtTheLastOneSeen", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [200, next("v1_10"), page(row(12, "c", 502), row(11, "b", 204), row(10, "a", 204))],
        [202, "", "{}"],
      ]);
      const seen = yield* Effect.provide(
        Hooks.use((h) => Effect.map(h.deliveries(Option.some(10)), (l) => l.deliveries)),
        gh.layer,
      );
      expect(seen.map((d) => d.id)).toEqual([12, 11]);
      expect(seen[0] && !delivered(seen[0])).toBe(true);
      expect(seen[1] && delivered(seen[1])).toBe(true);
      yield* Effect.provide(
        Hooks.use((h) => h.redeliver(12)),
        gh.layer,
      );
      expect(gh.lines()).toEqual([
        "GET /app/hook/deliveries?per_page=100",
        "POST /app/hook/deliveries/12/attempts",
      ]);
      // Signed as the App: a JWT, never an installation token.
      for (const c of gh.calls) expect(c.token.split(".").length).toBe(3);
    }),
  );

  // Not in the Rust suite: pages follow the link until one reaches the last seen.
  it.effect("pagesFollowTheLinkUntilOneReachesTheLastSeen", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [200, next("p2"), page(row(30, "c", 500), row(29, "b", 204))],
        [200, next("p3"), page(row(28, "a", 204), row(27, "z", 204))],
      ]);
      const [seen, requests] = yield* Effect.provide(
        countRequests(
          Hooks.use((h) => Effect.map(h.deliveries(Option.some(27)), (l) => l.deliveries)),
        ),
        gh.layer,
      );
      expect(seen.map((d) => d.id)).toEqual([30, 29, 28]);
      expect(requests).toBe(2);
      expect(gh.lines()[1]).toBe("GET /app/hook/deliveries?per_page=100&cursor=p2");
    }),
  );

  // Not in the Rust suite: without a last one seen, the newest page alone, as the Rust.
  it.effect("withoutALastOneSeenTheNewestPageAlone", () =>
    Effect.gen(function* () {
      const gh = hooks([[200, next("p2"), page(row(3, "c", 500))]]);
      const seen = yield* Effect.provide(
        Hooks.use((h) => h.deliveries(Option.none())),
        gh.layer,
      );
      expect(seen.deliveries.map((d) => d.id)).toEqual([3]);
      expect(seen.reached).toBe(true);
    }),
  );

  // Not in the Rust suite: the worst case is `MAX_DELIVERY_PAGES` pages, and what they held.
  it.effect("pagingStopsAtItsCap", () =>
    Effect.gen(function* () {
      const responses: Array<Scripted> = [];
      for (let i = 0; i < MAX_DELIVERY_PAGES; i++) {
        responses.push([200, next(`p${i + 2}`), page(row(1000 - i, `g${i}`, 500))]);
      }
      const gh = hooks(responses);
      const [seen, requests] = yield* Effect.provide(
        countRequests(Hooks.use((h) => h.deliveries(Option.some(1)))),
        gh.layer,
      );
      expect(requests).toBe(MAX_DELIVERY_PAGES);
      expect(seen.deliveries.length).toBe(MAX_DELIVERY_PAGES);
      // Not reached: where to go on from is the page after the last read.
      expect(seen.reached).toBe(false);
      expect(seen.next).toEqual(
        Option.some(`/app/hook/deliveries?per_page=100&cursor=p${MAX_DELIVERY_PAGES + 1}`),
      );
    }),
  );

  // Not in the Rust suite: a link back to a page already read fails, rather than loop.
  it.effect("aRepeatedCursorFails", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [200, next("p2"), page(row(9, "c", 500))],
        [200, next("p2"), page(row(8, "b", 500))],
      ]);
      const e = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.deliveries(Option.some(1))),
          gh.layer,
        ),
      );
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(gh.calls.length).toBe(2);
    }),
  );

  // Not in the Rust suite: a link off GitHub's API is never followed with the App's JWT.
  it.effect("aLinkOffGitHubIsNotFollowed", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [
          200,
          'link: <https://evil.example/app/hook/deliveries?c=2>; rel="next"\r\n',
          page(row(9, "c", 500)),
        ],
      ]);
      const e = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.deliveries(Option.some(1))),
          gh.layer,
        ),
      );
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(gh.calls.length).toBe(1);
    }),
  );

  // Not in the Rust suite: a page missing a field the Rust requires fails, as serde fails.
  it.effect("aPageMissingAFieldFails", () =>
    Effect.gen(function* () {
      const gh = hooks([[200, "", '[{"id":1,"guid":"a","event":"push"}]']]);
      const e = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.deliveries(Option.none())),
          gh.layer,
        ),
      );
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
    }),
  );

  // Not in the Rust suite: a rate limit fails at once with when it lifts, and nothing more goes.
  it.effect("aRateLimitFailsAtOnce", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const gh = hooks([[429, "retry-after: 30\r\n", ""]]);
      const e = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.deliveries(Option.none())),
          gh.layer,
        ),
      );
      expect(e._tag).toBe("GitHubRateLimited");
      expect(e._tag === "GitHubRateLimited" && DateTime.toEpochMillis(e.until)).toBe(1_030_000);
      expect(gh.calls.length).toBe(1);
    }),
  );

  // Not in the Rust suite: a redelivery goes once, a 5xx too, as a repeat is another delivery;
  // GitHub's 404 is the delivery gone.
  it.effect("aRedeliveryGoesOnce", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [502, "", ""],
        [404, "", '{"message":"Not Found"}'],
      ]);
      const failed = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.redeliver(5)),
          gh.layer,
        ),
      );
      expect(failed._tag).toBe("GitHubFailed");
      const gone = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.redeliver(6)),
          gh.layer,
        ),
      );
      expect(gone._tag).toBe("GitHubNotFound");
      expect(gh.calls.length).toBe(2);
    }),
  );
  // Not in the Rust suite: an empty page that still names a next ends the listing, as reached.
  it.effect("anEmptyPageWithANextEndsTheListing", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [200, next("p2"), page(row(9, "c", 500))],
        [200, next("p3"), "[]"],
      ]);
      const listing = yield* Effect.provide(
        Hooks.use((h) => h.deliveries(Option.some(1))),
        gh.layer,
      );
      expect(listing.deliveries.map((d) => d.id)).toEqual([9]);
      expect(listing.reached).toBe(true);
      expect(gh.calls.length).toBe(2);
    }),
  );

  // Not in the Rust suite: a listing goes on from the page an earlier one stopped before.
  it.effect("aListingGoesOnFromWhereOneStopped", () =>
    Effect.gen(function* () {
      const gh = hooks([[200, next("p9"), page(row(5, "b", 500), row(4, "a", 204))]]);
      const listing = yield* Effect.provide(
        Hooks.use((h) =>
          h.deliveries(Option.some(4), "/app/hook/deliveries?per_page=100&cursor=p8"),
        ),
        gh.layer,
      );
      expect(gh.lines()).toEqual(["GET /app/hook/deliveries?per_page=100&cursor=p8"]);
      expect(listing.deliveries.map((d) => d.id)).toEqual([5]);
      expect(listing.reached).toBe(true);
    }),
  );

  // Not in the Rust suite: a place to go on from that is no page of deliveries is refused, unsent.
  it.effect("aPlaceThatIsNoPageOfDeliveriesIsRefused", () =>
    Effect.gen(function* () {
      const gh = hooks([]);
      for (const from of ["/app/installations", "https://evil.example/app/hook/deliveries?x", ""]) {
        const e = yield* Effect.flip(
          Effect.provide(
            Hooks.use((h) => h.deliveries(Option.some(1), from)),
            gh.layer,
          ),
        );
        expect(e._tag).toBe("GitHubFailed");
      }
      expect(gh.calls.length).toBe(0);
    }),
  );

  // Not in the Rust suite: a next page that is no page of deliveries is not followed.
  it.effect("aNextThatIsNoPageOfDeliveriesIsNotFollowed", () =>
    Effect.gen(function* () {
      const gh = hooks([
        [
          200,
          'link: <https://api.github.com/app/installations?page=2>; rel="next"\r\n',
          page(row(9, "c", 500)),
        ],
      ]);
      const e = yield* Effect.flip(
        Effect.provide(
          Hooks.use((h) => h.deliveries(Option.some(1))),
          gh.layer,
        ),
      );
      expect(e._tag).toBe("GitHubFailed");
      expect(gh.calls.length).toBe(1);
    }),
  );
});
