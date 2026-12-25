// The Rust's tests of the history, statistics and billing routes, by name, at the HTTP level
// through the mounted API: `crates/web/src/lib.rs`, `api.rs`, `review_stats.rs`, and
// `crates/billing/src/tests.rs` where a route shows what it tests. Where the Rust's test seeds
// rows through its store, these seed the same rows through `Projection.apply`, or `Billing`.
// A Rust test that also reaches a route left 501 here (`/api/w/1/events`) keeps its other halves.
import { describe, it } from "@effect/vitest";
import { QueueHandlers } from "@mergeloop/api/handlers";
import { hash } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import { Billing, History, Sessions, type Subscription, Workspaces } from "@mergeloop/workspace";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vitest";
import { GitHubAccess, QueueLanes, Stripe } from "../src/index.ts";
import { PullStatus } from "../src/pullStatus.ts";
import { make as queuePort } from "../src/queue.ts";
import { FakeStripe } from "./fakeStripe.ts";
import { eventRow, exitRow, finding, known, project, reviewRow, summaryOf } from "./seed.ts";
import {
  type Answer,
  app,
  type Call,
  github,
  HOUR,
  MIN,
  req,
  type Scripted,
  session,
  T0,
  T0_SECS,
  toolCall,
  userToken,
} from "./support.ts";
import { passingTime } from "./walk.ts";

const get = (path: string, headers: Record<string, string> = {}) => req("GET", path, { headers });
// biome-ignore lint/suspicious/noExplicitAny: a JSON answer, read field by field as the Rust's tests do.
type Json = any;
const jsonOf = (a: Answer) => JSON.parse(a.text) as Json;
const COOKIE = { cookie: "mp_session=tok" };

const OR = { installationId: 1, repoId: 501 };
const SECRET = { installationId: 1, repoId: 502 };
const OTHER = { installationId: 1, repoId: 503 };

/** GitHub as `support.ts`'s, the user also reading `o/other`. */
const readsOther = (call: Call): Scripted =>
  call.path.startsWith("/user/installations/1/repositories")
    ? [
        200,
        "",
        JSON.stringify({
          total_count: 2,
          repositories: [
            { id: OR.repoId, full_name: "o/r" },
            { id: OTHER.repoId, full_name: "o/other" },
          ],
        }),
      ]
    : github(call);

const sub = (status: string, trialEnd: number | null = null): Subscription => ({
  customer: "cus",
  id: "sub",
  item: "si",
  status,
  quantity: 1,
  trialEnd: Option.fromNullishOr(trialEnd),
});

describe("crates/web/src/lib.rs", () => {
  it.effect("billing_shows_only_when_on", () =>
    Effect.gen(function* () {
      const off = app({ stripe: Stripe.off });
      const atOff = yield* off.run(
        Effect.gen(function* () {
          yield* session("tok");
          return yield* off.fetch(get("/api/w/1/billing", COOKIE));
        }),
      );
      expect([atOff.status, atOff.text]).toEqual([200, "null"]);
      const on = app();
      yield* on.run(
        Effect.gen(function* () {
          yield* session("tok");
          const view = jsonOf(yield* on.fetch(get("/api/w/1/billing", COOKIE)));
          expect(view.access).toBe("new");
          expect(view.pricing.price_usd).toBe(15);
          expect((yield* on.fetch(get("/api/w/2/billing", COOKIE))).status).toBe(404);
        }),
      );
    }),
  );

  it.effect("a_stripe_webhook_needs_billing_and_its_signature", () =>
    Effect.gen(function* () {
      const stripe = (a: ReturnType<typeof app>, signature: string) =>
        a.run(
          Effect.map(
            a.fetch(
              req("POST", "/webhooks/stripe", {
                headers: { "stripe-signature": signature },
                body: "{}",
              }),
            ),
            (r) => [r.status, r.text],
          ),
        );
      const off = app({ stripe: Stripe.off });
      expect(yield* stripe(off, "t=1,v1=00")).toEqual([404, "billing is off"]);
      const on = app();
      expect(yield* stripe(on, "t=1,v1=00")).toEqual([401, "bad signature"]);
    }),
  );

  it.effect("a_user_reaches_only_the_repos_they_can_read (its history and lanes halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        yield* known(1, 502, "o/secret");
        // `o/r` the user reads; `o/secret`, in the same workspace, they do not.
        for (const [r, name, number] of [
          [OR, "o/r", 1],
          [SECRET, "o/secret", 2],
        ] as const) {
          yield* project([
            eventRow(r, 1, number, "enqueued", "", T0),
            exitRow(r, 2, {
              pr: number + 10,
              outcome: "merged",
              at: T0,
              summary: summaryOf(`PR of ${name}`, null),
            }),
            reviewRow(r, 1, number, "pending", T0),
          ]);
        }
        const read = (path: string) =>
          Effect.map(a.fetch(get(path, COOKIE)), (r) => [r.status, r.text] as const);
        const reposIn = (list: Array<Json>) =>
          list.flatMap((v) => (typeof v.repo === "string" ? [v.repo] : []));

        const [, history] = yield* read("/api/w/1/history?days=30");
        expect(reposIn(JSON.parse(history).exits)).toEqual(["o/r"]);
        const [, secret] = yield* read("/api/w/1/history?days=30&repo=o/secret");
        expect(JSON.parse(secret).exits).toEqual([]);
        const [, stats] = yield* read("/api/w/1/history/stats?days=30");
        expect(reposIn(JSON.parse(stats).current)).toEqual(["o/r"]);
        const [status, review] = yield* read("/api/w/1/history/review?days=30");
        expect(status).toBe(200);
        expect(JSON.parse(review).prs).toBe(1);
        expect(JSON.parse(review).rounds.not_passed).toBe(1);
        const [, reviewSecret] = yield* read("/api/w/1/history/review?days=30&repo=o/secret");
        expect(JSON.parse(reviewSecret).prs).toBe(0);

        const [lanesStatus, lanes] = yield* read("/api/w/1/lanes");
        expect(lanesStatus).toBe(200);
        expect(reposIn(JSON.parse(lanes))).toEqual(["o/r", "o/r"]);
        expect([(yield* read("/api/w/1/lanes?repo=o/secret"))[0]]).toEqual([404]);
        expect([(yield* read("/api/w/1/lanes?repo=o/r"))[0]]).toEqual([200]);
        // Only the readable repo's object was asked.
        expect(a.lanes).toEqual([501, 501]);

        for (const [path, ofA] of [
          ["/api/w/1/events?repo=o/secret", "/api/w/1/events?repo=o/r"],
          // GitHub's repo names ignore case.
          ["/api/w/1/events?repo=O/Secret", "/api/w/1/events?repo=O/R"],
        ] as const) {
          expect([path, (yield* read(path))[0]]).toEqual([path, 404]);
          expect([ofA, (yield* read(ofA))[0]]).toEqual([ofA, 200]);
        }
      }),
    );
  });

  it.effect("lists the lanes by repo, then trunk, as the Rust's store orders them", () => {
    const a = app({ github: readsOther });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        yield* known(1, 503, "o/other");
        const lanes = yield* a.fetch(get("/api/w/1/lanes", COOKIE));
        expect(lanes.status).toBe(200);
        expect((JSON.parse(lanes.text) as Array<Json>).map((l) => [l.repo, l.trunk])).toEqual([
          ["o/other", "main"],
          ["o/other", "release"],
          ["o/r", "main"],
          ["o/r", "release"],
        ]);
      }),
    );
  });

  // Not the Rust's, which read every lane from one database: each repo's lanes are its object's,
  // so only the repos whose queue runs are asked (the workspace's own row says so), and one that
  // cannot answer shows as that repo, said why, among the others.
  it.effect("asks only the repos whose queue runs", () => {
    const a = app({ github: readsOther });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        yield* known(1, 503, "o/other");
        yield* (yield* Workspaces).setEnabled(
          1,
          { repoId: 503, name: Option.getOrThrow(RepoName.parse("o/other")) },
          Option.some(false),
          T0,
        );
        const lanes = yield* a.fetch(get("/api/w/1/lanes", COOKIE));
        expect(lanes.status).toBe(200);
        expect(a.lanes).toEqual([501]);
        expect(new Set((JSON.parse(lanes.text) as Array<Json>).map((l) => l.repo))).toEqual(
          new Set(["o/r"]),
        );
      }),
    );
  });

  it.effect("shows a repo whose object cannot answer as that repo, said why", () => {
    const a = app({ github: readsOther, lanesDown: [503] });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        yield* known(1, 503, "o/other");
        const lanes = yield* a.fetch(get("/api/w/1/lanes", COOKIE));
        expect(lanes.status).toBe(200);
        expect(JSON.parse(lanes.text)).toEqual([
          {
            repo: "o/other",
            trunk: "",
            entries: [],
            batch: null,
            unavailable: "its queue could not be read",
          },
          { repo: "o/r", trunk: "main", entries: [], batch: null },
          { repo: "o/r", trunk: "release", entries: [], batch: null },
        ]);
      }),
    );
  });

  it.effect("a_user_reaches_only_their_workspaces (its lanes and events halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        expect((yield* a.fetch(get("/api/w/1/lanes", COOKIE))).status).toBe(200);
        expect((yield* a.fetch(get("/api/w/2/lanes", COOKIE))).status).toBe(404);
        expect((yield* a.fetch(get("/api/w/1/events?repo=o/r", COOKIE))).status).toBe(200);
        expect((yield* a.fetch(get("/api/w/2/events?repo=o/r", COOKIE))).status).toBe(404);
      }),
    );
  });

  it.effect("a_session_checked_lately_or_from_before_is_not_checked (its events half)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        // An hour has not passed: the session is not checked, though GitHub would refuse its
        // token. The token does not read the repos.
        yield* session("old", { checkedAt: T0 - MIN, github: userToken("ghu_x", T0_SECS - 10) });
        const events = () => a.fetch(get("/api/w/1/events?repo=o/r", { cookie: "mp_session=old" }));
        expect((yield* events()).status).toBe(401);
        // A session from before sessions kept the token signs in again to see which repos it
        // can read.
        yield* (yield* Sessions).delete(yield* hash("old"));
        yield* session("old", { checkedAt: 0, github: null });
        expect((yield* events()).status).toBe(401);
      }),
    );
  });

  it.effect("an_mcp_tool_calls_its_route (its history half)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: userToken("ghu_x", T0_SECS + HOUR) });
        const res = jsonOf(
          yield* a.fetch(toolCall("list_history", { workspace: 1, days: 400 }, "old")),
        );
        expect([res.result.isError, res.result.content[0].text]).toEqual([
          true,
          "days must be from 1 to 365",
        ]);
      }),
    );
  });

  it.effect("mcp_takes_a_github_token_or_a_session_that_holds_one (its history call)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("old", { checkedAt: T0 - MIN, github: userToken("ghu_x", T0_SECS + HOUR) });
        const res = jsonOf(yield* a.fetch(toolCall("list_history", { days: 7 }, "old")));
        expect(res.result.isError).toBe(true);
        const err: string = res.result.content[0].text;
        expect(err.includes("`repo`") && err.includes("`workspace`")).toBe(true);
      }),
    );
  });
});

describe("crates/web/src/api.rs", () => {
  it.effect("llm_stats_group_by_model_and_effort_costliest_first", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        const runs: ReadonlyArray<readonly [string, string]> = [
          ["resolved", "a.rs in 3 turns, $0.40, by m at high effort"],
          ["fix", "2 turns, $0.10, by m at high effort"],
          ["unfixed", "6 turns, $0.20, by m at high effort"],
          ["fix", "5 turns, $1.00, by m at max effort"],
          // Unlike the Rust's test, which has a run with no model: every run now names the
          // grant's, from the proxy's record. One with no price is unpriced.
          ["fix", "4 turns, by u at low effort"],
        ];
        yield* project(runs.map(([kind, message], i) => eventRow(OR, i + 1, 1, kind, message, T0)));
        const stats = jsonOf(yield* a.fetch(get("/api/w/1/history/stats?days=30", COOKIE))).llms;
        expect(stats.map((l: Json) => [l.model, l.effort])).toEqual([
          ["m", "max"],
          ["m", "high"],
          ["u", "low"],
        ]);
        expect([stats[1].rebase.runs, stats[1].rebase.turns]).toEqual([1, 3]);
        const fix = stats[1].fix;
        expect([fix.runs, fix.failed, fix.turns]).toEqual([2, 1, 8]);
        expect(Math.abs(fix.cost_usd - 0.3)).toBeLessThan(1e-9);
        expect([stats[2].fix.runs, stats[2].fix.unpriced]).toEqual([1, 1]);
      }),
    );
  });
});

/** A change the review asked for: `change` of the Rust's test. */
const change = (
  id: string,
  sentBack: boolean,
  outcome: "fixed" | "wrong" | "intended" | "dismissed" | null,
) => finding(id, { lean: "change", asked: !sentBack, sentBack, outcome });

/** The review statistics of `rows`, all in `o/r` (or as given), as the route answers them. */
const reviewStats = (
  rows: ReadonlyArray<ReturnType<typeof reviewRow>>,
  o: { readonly github?: (call: Call) => Scripted } = {},
) => {
  const a = app(o.github === undefined ? {} : { github: o.github });
  return a.run(
    Effect.gen(function* () {
      yield* session("tok");
      yield* known(1, 501, "o/r");
      yield* known(1, 503, "o/other");
      if (rows.length > 0) yield* project(rows);
      const res = yield* a.fetch(get("/api/w/1/history/review?days=30", COOKIE));
      expect(res.status).toBe(200);
      return jsonOf(res);
    }),
  );
};

/** Review `id` of PR `number`, in `o/r`, made an hour back. */
const review = (
  id: number,
  number: number,
  status: Parameters<typeof reviewRow>[3],
  findings: ReadonlyArray<ReturnType<typeof finding>> = [],
  o: { readonly answered?: boolean; readonly waitedSecs?: number; readonly repo?: typeof OR } = {},
) =>
  reviewRow(o.repo ?? OR, id, number, status, T0 - HOUR, {
    findings,
    answered: o.answered ?? false,
    waitedSecs: Option.fromNullishOr(o.waitedSecs),
  });

describe("crates/web/src/review_stats.rs", () => {
  it.effect("each_change_counts_by_what_became_of_it", () =>
    Effect.gen(function* () {
      const fine = finding("f9", { lean: "fine", asked: true });
      const withdrawn = finding("f4", {
        lean: "change",
        sentBack: false,
        withdrawn: true,
        asked: false,
        outcome: "intended",
      });
      const cleared = finding("f6", { lean: "change", sentBack: false, asked: false });
      const s = yield* reviewStats([
        review(1, 7, "changes", [
          change("f1", true, "fixed"),
          change("f2", true, "wrong"),
          change("f3", false, "dismissed"),
          withdrawn,
          change("f5", true, null),
          // A note that held nothing, and a question about what is fine: no change asked for.
          cleared,
          fine,
        ]),
        review(2, 7, "approved", [change("f1", true, "fixed")]),
      ]);
      expect(s.changes).toEqual({ fixed: 2, wrong: 1, intended: 1, dismissed: 1, open: 1 });
    }),
  );

  it.effect("a_pr_passes_on_its_first_approval_counting_only_finished_reviews", () =>
    Effect.gen(function* () {
      const s = yield* reviewStats([
        // #1 passes on its first review.
        review(1, 1, "approved"),
        // #2 on its second; a re-review after it passed does not count.
        review(3, 2, "approved"),
        review(2, 2, "changes"),
        review(9, 2, "changes"),
        // #3 on its fifth: a stale or pending one is no review.
        review(10, 3, "changes"),
        review(11, 3, "stale"),
        review(12, 3, "asks"),
        review(13, 3, "changes"),
        review(14, 3, "changes"),
        review(15, 3, "approved"),
        // #4 has not passed.
        review(20, 4, "changes"),
        review(21, 4, "pending"),
      ]);
      expect(s.prs).toBe(4);
      expect(s.rounds).toEqual({
        passed: 3,
        first_review: 1,
        one_round: 2,
        five_plus: 1,
        mean_reviews: 8 / 3,
        not_passed: 1,
      });
    }),
  );

  it.effect("a_review_after_the_pr_passed_counts_for_nothing", () =>
    Effect.gen(function* () {
      const asked = (id: number) =>
        review(id, 1, "approved", [change("f2", false, "dismissed")], { answered: true });
      const s = yield* reviewStats([
        review(1, 1, "changes", [change("f1", true, "fixed")]),
        asked(2),
        // A rebase carries the approval to a new head, findings and all.
        asked(3),
      ]);
      expect(s.changes).toEqual({ fixed: 1, wrong: 0, intended: 0, dismissed: 1, open: 0 });
      expect([s.humans.asked_prs, s.humans.answered]).toEqual([1, 1]);
    }),
  );

  it.effect("a_pr_in_another_repo_is_another_pr", () =>
    Effect.gen(function* () {
      const s = yield* reviewStats(
        [review(1, 1, "approved"), review(2, 1, "approved", [], { repo: OTHER })],
        { github: readsOther },
      );
      expect([s.prs, s.rounds.first_review]).toEqual([2, 2]);
    }),
  );

  it.effect("people_are_counted_by_the_prs_they_were_asked_about_and_how_long_they_took", () =>
    Effect.gen(function* () {
      const answered = (id: number, number: number, secs: number) =>
        review(id, number, "approved", [], { answered: true, waitedSecs: secs });
      const s = yield* reviewStats([
        answered(1, 1, 60),
        review(2, 2, "asks"),
        answered(3, 2, 600),
        answered(4, 3, 120),
        review(5, 4, "approved"),
      ]);
      expect(s.humans).toEqual({ asked_prs: 3, answered: 3, wait_p50_secs: 120 });
      const none = yield* reviewStats([review(1, 1, "approved")]);
      expect(none.humans).toEqual({ asked_prs: 0, answered: 0, wait_p50_secs: null });
      expect(none.rounds.mean_reviews).toBe(1);
      expect((yield* reviewStats([])).rounds.mean_reviews).toBe(null);
    }),
  );
});

/** The billing view of a workspace with `subscription`, at `T0`. */
const billingOf = (subscription: Subscription | null) => {
  const a = app();
  return a.run(
    Effect.gen(function* () {
      yield* session("tok");
      if (subscription !== null) yield* (yield* Billing).setSubscription(1, subscription);
      return jsonOf(yield* a.fetch(get("/api/w/1/billing", COOKIE)));
    }),
  );
};

describe("crates/billing/src/tests.rs", () => {
  it.effect("a_subscription_is_live_while_trialing_or_paying", () =>
    Effect.gen(function* () {
      expect((yield* billingOf(null)).access).toBe("new");
      expect((yield* billingOf(sub("trialing", T0))).access).toBe("trial");
      for (const status of ["active", "past_due"]) {
        expect([status, (yield* billingOf(sub(status))).access]).toEqual([status, "subscribed"]);
      }
      for (const status of ["canceled", "unpaid", "paused", "incomplete_expired"]) {
        expect([status, (yield* billingOf(sub(status))).access]).toEqual([status, "ended"]);
      }
    }),
  );

  it.effect("private_repo_authors_take_seats_until_freed", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const billing = yield* Billing;
        // As `queued` takes them for a private repo's authors.
        yield* billing.addSeat(1, "bob", T0);
        yield* billing.addSeat(1, "ada", T0);
        yield* billing.addSeat(1, "bob", T0 + 1);
        expect(jsonOf(yield* a.fetch(get("/api/w/1/billing", COOKIE))).seats).toEqual([
          "ada",
          "bob",
        ]);
        const free = () =>
          a.fetch(req("DELETE", "/api/w/1/billing/seats/bob", { headers: COOKIE }));
        const freed = yield* free();
        expect([freed.status, jsonOf(freed).seats]).toEqual([200, ["ada"]]);
        expect(yield* Effect.map(free(), (r) => [r.status, r.text])).toEqual([404, "no such seat"]);
      }),
    );
  });
});

describe("billing, beyond the Rust's tests", () => {
  it.effect("a trial's days left count its last day, partly; one past its end has none", () =>
    Effect.gen(function* () {
      const day = 24 * HOUR;
      // Whole seconds, as Stripe's `trial_end`; the request's clock at `T0`.
      for (const [ends, left] of [
        [T0 + 3 * day, 3],
        [T0 + 3 * day + 1000, 4],
        [T0 + 1000, 1],
        [T0, 0],
        [T0 - day, 0],
      ] as const) {
        expect([ends - T0, (yield* billingOf(sub("trialing", ends))).trial_days_left]).toEqual([
          ends - T0,
          left,
        ]);
      }
      // A trial Stripe gave no end: `unwrap_or_default`, long past.
      expect((yield* billingOf(sub("trialing"))).trial_days_left).toBe(0);
      expect((yield* billingOf(sub("active"))).trial_days_left).toBe(null);
    }),
  );

  it.effect("checkout and the portal check what the Rust's check, then ask Stripe", () => {
    const a = app();
    const sent = () =>
      a.stripe.calls.map((c) => {
        const f = new URLSearchParams(c.body);
        const who = c.query.get("customer") ?? f.get("customer") ?? "";
        return c.method === "POST" && c.path === "/v1/checkout/sessions"
          ? `${c.method} ${c.path} ${f.get("line_items[0][quantity]")} ${f.get("subscription_data[trial_period_days]") ?? "-"} ${who}`
          : `${c.method} ${c.path} ${who}`.trimEnd();
      });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const post = (path: string) =>
          Effect.map(a.fetch(req("POST", path, { headers: COOKIE })), (r) => [r.status, r.text]);
        // No workspace row yet: the account names none.
        expect(yield* post("/api/w/1/billing/checkout")).toEqual([404, "no such workspace"]);
        yield* (yield* Workspaces).saveWorkspaces(
          [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
          T0,
        );
        expect(yield* post("/api/w/1/billing/portal")).toEqual([409, "Not subscribed yet."]);
        const first = yield* post("/api/w/1/billing/checkout");
        expect(first[0]).toBe(200);
        expect(JSON.parse(first[1] as string).url).toMatch(
          /^https:\/\/checkout\.stripe\.com\/c\/pay\/cs_/,
        );
        const billing = yield* Billing;
        yield* billing.addSeat(1, "ada", T0);
        yield* billing.addSeat(1, "bob", T0);
        yield* billing.setSubscription(1, { ...sub("canceled"), customer: "cus_ws1" });
        expect((yield* post("/api/w/1/billing/checkout"))[0]).toBe(200);
        const portal = yield* post("/api/w/1/billing/portal");
        expect(portal[0]).toBe(200);
        expect(JSON.parse(portal[1] as string).url).toMatch(/^https:\/\/billing\.stripe\.com\/p\//);
        yield* billing.setSubscription(1, sub("past_due"));
        expect(yield* post("/api/w/1/billing/checkout")).toEqual([502, "already subscribed"]);
        // One seat at least; a trial only before any subscription, by the store and Stripe. The
        // workspace's customer made first, and every checkout its; the second, of another form,
        // expired the first's session. The stored subscription's customer is asked too.
        expect(sent()).toEqual([
          "POST /v1/customers",
          "GET /v1/subscriptions cus_1",
          // The open sessions, then the newest of any status, whose id the key is made of.
          "GET /v1/checkout/sessions cus_1",
          "GET /v1/checkout/sessions cus_1",
          "POST /v1/checkout/sessions 1 14 cus_1",
          // The open sessions again, after the make: only the oldest stays open.
          "GET /v1/checkout/sessions cus_1",
          "GET /v1/subscriptions cus_1",
          "GET /v1/subscriptions cus_1",
          "GET /v1/subscriptions cus_ws1",
          "GET /v1/checkout/sessions cus_1",
          "POST /v1/checkout/sessions/cs_2/expire",
          "GET /v1/checkout/sessions cus_1",
          "POST /v1/checkout/sessions 2 - cus_1",
          "GET /v1/checkout/sessions cus_1",
          "GET /v1/subscriptions cus_1",
          "GET /v1/subscriptions cus_ws1",
          "POST /v1/billing_portal/sessions cus_ws1",
        ]);
        expect(a.stripe.open(T0).map((s) => s.customer)).toEqual(["cus_1"]);
      }),
    );
  });

  it.effect(
    "Stripe's webhook saves the subscription it names, as Stripe has it, and nothing else",
    () =>
      Effect.gen(function* () {
        const hook = (a: ReturnType<typeof app>, payload: unknown, raw?: string) =>
          a.run(
            Effect.gen(function* () {
              const e = a.stripe.event(payload, T0_SECS);
              const r = yield* a.fetch(
                req("POST", "/webhooks/stripe", {
                  headers: {
                    "stripe-signature":
                      raw === undefined ? e.signature : a.stripe.signed(raw, T0_SECS).signature,
                  },
                  body: raw ?? e.body,
                }),
              );
              return [r.status, r.text, yield* (yield* Billing).subscription(1)] as const;
            }),
          );
        const fresh = () => {
          const f = new FakeStripe();
          f.addSubscription({ id: "sub_9", quantity: 3, metadata: { installation_id: "1" } });
          return app({ stripeApi: f });
        };
        // The payload says canceled; Stripe says active: Stripe's word is stored.
        const updated = {
          type: "customer.subscription.updated",
          data: {
            object: {
              id: "sub_9",
              status: "canceled",
              items: { data: [{ id: "x", quantity: 99 }] },
            },
          },
        };
        const [status, , saved] = yield* hook(fresh(), updated);
        expect(status).toBe(204);
        expect(Option.map(saved, (s) => [s.id, s.status, s.quantity, s.item])).toEqual(
          Option.some(["sub_9", "active", 3, "si_sub_9"]),
        );
        const completed = {
          type: "checkout.session.completed",
          data: { object: { subscription: "sub_9" } },
        };
        const a = fresh();
        expect((yield* hook(a, completed))[0]).toBe(204);
        expect(a.stripe.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
          "GET /v1/prices/price_seat",
          "GET /v1/subscriptions/sub_9",
          "GET /v1/subscriptions/sub_9",
        ]);
        // Another product's subscription, on the shared account: nothing saved.
        const f = new FakeStripe();
        f.addSubscription({ id: "sub_9", metadata: { product: "nebula" } });
        const theirs = yield* hook(app({ stripeApi: f }), updated);
        expect([theirs[0], theirs[2]]).toEqual([204, Option.none()]);
        // An event of no subscription asks Stripe nothing.
        const none = fresh();
        expect(
          (yield* hook(none, { type: "invoice.paid", data: { object: { id: "in_1" } } }))[0],
        ).toBe(204);
        expect(none.stripe.calls).toEqual([]);
        expect((yield* hook(fresh(), null, "{not json"))[0]).toBe(400);
      }),
  );
});

/** `n` exits of `o/r`, an hour apart, newest first by id: PR `1000 + i`, `outcomes` in turn. */
const exits = (n: number, outcomes: ReadonlyArray<string> = ["merged"], from = 0) =>
  Array.from({ length: n }, (_, i) =>
    exitRow(OR, from + i + 1, {
      pr: 1000 + from + i,
      outcome: outcomes[(from + i) % outcomes.length] as string,
      at: T0 - (n - i) * HOUR,
      summary: summaryOf(`PR ${from + i}`, {
        login: i % 2 === 0 ? "ada" : "bob",
        avatarUrl: "",
        bot: false,
      }),
    }),
  );

/** `self` in a world where the user reads `o/r`, which holds `rows`. */
const withHistory = <A, E>(
  rows: ReadonlyArray<Parameters<typeof project>[0][number]>,
  // biome-ignore lint/suspicious/noExplicitAny: whatever the world provides.
  self: (a: ReturnType<typeof app>) => Effect.Effect<A, E, any>,
) => {
  const a = app();
  return a.run(
    Effect.gen(function* () {
      yield* session("tok");
      yield* known(1, 501, "o/r");
      if (rows.length > 0) yield* project(rows);
      return yield* self(a);
    }),
  );
};

const page = (a: ReturnType<typeof app>, query: string) =>
  Effect.map(a.fetch(get(`/api/w/1/history?${query}`, COOKIE)), (r) =>
    r.status === 200
      ? { status: r.status, page: jsonOf(r) as { exits: Array<Json>; next: number | null } }
      : { status: r.status, text: r.text },
  );

describe("history, beyond the Rust's tests", () => {
  it.effect("pages by id, 50 at a time; a full last page still gives a cursor, as the Rust's", () =>
    withHistory(exits(100), (a) =>
      Effect.gen(function* () {
        const first = (yield* page(a, "days=30")) as Json;
        expect(first.page.exits.length).toBe(50);
        expect(first.page.next).toBe(first.page.exits[49].id);
        const ids = first.page.exits.map((e: Json) => e.id);
        expect(ids).toEqual([...ids].sort((x: number, y: number) => y - x));
        const second = (yield* page(a, `days=30&before=${first.page.next}`)) as Json;
        expect(second.page.exits.length).toBe(50);
        expect(second.page.exits[0].id).toBe(first.page.next - 1);
        const third = (yield* page(a, `days=30&before=${second.page.next}`)) as Json;
        expect(third.page).toEqual({ exits: [], next: null });
      }),
    ),
  );

  it.effect("a short page has no cursor", () =>
    withHistory(exits(49), (a) =>
      Effect.gen(function* () {
        const p = (yield* page(a, "days=30")) as Json;
        expect([p.page.exits.length, p.page.next]).toEqual([49, null]);
      }),
    ),
  );

  it.effect("outcome, author and the window each narrow it", () =>
    withHistory(exits(10, ["merged", "ejected", "dequeued", "cancelled", "merged-outside"]), (a) =>
      Effect.gen(function* () {
        const outcomes = (q: string) =>
          Effect.map(page(a, q), (p) => (p as Json).page.exits.map((e: Json) => e.outcome));
        expect(yield* outcomes("days=30&outcome=removed")).toEqual([
          "removed",
          "removed",
          "removed",
          "removed",
          "removed",
          "removed",
        ]);
        expect((yield* outcomes("days=30&outcome=ejected")).length).toBe(2);
        const authors = yield* Effect.map(page(a, "days=30&author=bob"), (p) =>
          (p as Json).page.exits.map((e: Json) => e.author.login),
        );
        expect(authors).toEqual(["bob", "bob", "bob", "bob", "bob"]);
        // `at > now - days`: of 10 exits 1 to 10 hours back, a day holds all; none is older.
        expect((yield* outcomes("days=1")).length).toBe(10);
      }),
    ),
  );

  it.effect(
    "one PR of a repo is from any time, and `days` is not read; without a repo, it is",
    () =>
      withHistory(
        [
          exitRow(OR, 1, {
            pr: 7,
            outcome: "merged",
            at: T0 - 300 * 24 * HOUR,
            summary: summaryOf("old", null),
          }),
          exitRow(OR, 2, {
            pr: 8,
            outcome: "merged",
            at: T0 - HOUR,
            summary: summaryOf("new", null),
          }),
        ],
        (a) =>
          Effect.gen(function* () {
            const titles = (q: string) =>
              Effect.map(page(a, q), (p) =>
                "page" in p
                  ? (p as Json).page.exits.map((e: Json) => e.title)
                  : [p.status, (p as Json).text],
              );
            expect(yield* titles("days=0&repo=o/r&pr=7")).toEqual(["old"]);
            expect(yield* titles("days=30&pr=7")).toEqual(["new"]);
            expect(yield* titles("days=0&pr=7")).toEqual([400, "days must be from 1 to 365"]);
            // A PR past what JavaScript holds is none of the repo's.
            expect(yield* titles("days=0&repo=o/r&pr=18446744073709551615")).toEqual([]);
          }),
      ),
  );

  it.effect("a cursor at or below 0, or past what JavaScript holds, pages as the Rust's", () =>
    withHistory(exits(3), (a) =>
      Effect.gen(function* () {
        const count = (q: string) => Effect.map(page(a, q), (p) => (p as Json).page.exits.length);
        expect(yield* count("days=30&before=0")).toBe(0);
        expect(yield* count("days=30&before=-5")).toBe(0);
        expect(yield* count("days=30&before=-9223372036854775808")).toBe(0);
        expect(yield* count("days=30&before=9223372036854775807")).toBe(3);
      }),
    ),
  );

  it.effect("a bad repo or window is 400, after the caller is checked", () =>
    withHistory([], (a) =>
      Effect.gen(function* () {
        for (const path of [
          "/api/w/1/history",
          "/api/w/1/history/stats",
          "/api/w/1/history/review",
        ]) {
          const at = (q: string, headers = COOKIE) =>
            Effect.map(a.fetch(get(`${path}?${q}`, headers)), (r) => [r.status, r.text]);
          expect(yield* at("days=30&repo=nope")).toEqual([400, "repo must be owner/name"]);
          expect(yield* at("days=0")).toEqual([400, "days must be from 1 to 365"]);
          expect(yield* at("days=366")).toEqual([400, "days must be from 1 to 365"]);
          expect((yield* at("days=365"))[0]).toBe(200);
          // The repo is read before the window.
          expect(yield* at("days=0&repo=nope")).toEqual([400, "repo must be owner/name"]);
          // The caller first.
          expect((yield* at("days=0&repo=nope", { cookie: "mp_session=nope" }))[0]).toBe(401);
        }
      }),
    ),
  );

  it.effect("a repo's events: its name, then the caller, then the repo's object's", () =>
    withHistory([], (a) =>
      Effect.gen(function* () {
        const events = (q: string, headers = COOKIE) =>
          Effect.map(a.fetch(get(`/api/w/1/events?${q}`, headers)), (r) => [r.status, r.text]);
        expect(yield* events("repo=nope")).toEqual([400, "repo must be owner/name"]);
        expect(yield* events("repo=o/secret")).toEqual([404, "No repo o/secret."]);
        expect(yield* events("repo=o/r&pr=1")).toEqual([200, "[]"]);
        expect((yield* events("repo=o/r", { cookie: "mp_session=nope" }))[0]).toBe(401);
      }),
    ),
  );

  it.effect(
    "with a repo, the repos' rows are the author's in every repo; the developers the repo's",
    () =>
      withHistory(exits(4), (a) =>
        Effect.gen(function* () {
          yield* known(1, 503, "o/other");
          yield* project([
            exitRow(OTHER, 1, {
              pr: 1,
              outcome: "merged",
              at: T0 - HOUR,
              summary: summaryOf("x", { login: "cy", avatarUrl: "", bot: true }),
            }),
          ]);
          return yield* Effect.void;
        }).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              // The fake GitHub lists `o/r` alone: `o/other` is not read, so its exit counts nowhere.
              const s = jsonOf(
                yield* a.fetch(get("/api/w/1/history/stats?days=30&repo=o/r", COOKIE)),
              );
              expect(s.current.map((c: Json) => [c.repo, c.merged])).toEqual([
                ["o/r", 4],
                [null, 4],
              ]);
              expect(s.developers.map((d: Json) => [d.author.login, d.merged, d.bot])).toEqual([
                ["ada", 2, false],
                ["bob", 2, false],
              ]);
              expect(s.merged_by_day.length).toBe(30);
            }),
          ),
        ),
      ),
  );
});

describe("what the mutation pass asked for", () => {
  it.effect("an installation id past what JavaScript holds is no user's workspace", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, 501, "o/r");
        yield* project(exits(3));
        const big = "18446744073709551615";
        for (const path of [
          `/api/w/${big}/history?days=30`,
          `/api/w/${big}/history/stats?days=30`,
          `/api/w/${big}/history/review?days=30`,
          `/api/w/${big}/events?repo=o/r`,
        ]) {
          const res = yield* a.fetch(get(path, COOKIE));
          expect([path, res.status, res.text]).toEqual([path, 404, "no such workspace"]);
        }
      }),
    );
  });

  it.effect("a review run's cost counts toward its model's place", () =>
    withHistory(
      [
        eventRow(OR, 1, 1, "fix", "1 turns, $1.00, by first at high effort", T0 - HOUR),
        eventRow(OR, 2, 1, "fix", "1 turns, $0.50, by second at high effort", T0 - HOUR),
        eventRow(OR, 3, 1, "reviewed", "1 turns, $2.00, by second at high effort", T0 - HOUR),
      ],
      (a) =>
        Effect.gen(function* () {
          const s = jsonOf(yield* a.fetch(get("/api/w/1/history/stats?days=30", COOKIE)));
          expect(s.llms.map((l: Json) => [l.model, l.review.cost_usd])).toEqual([
            ["second", 2],
            ["first", 0],
          ]);
        }),
    ),
  );

  it.effect("of equal cost, a model comes where its earliest run of any task came", () =>
    withHistory(
      [
        eventRow(OR, 1, 1, "fix", "1 turns, by x at high effort", T0 - HOUR),
        eventRow(OR, 2, 1, "fix", "1 turns, by y at high effort", T0 - HOUR),
        eventRow(OR, 3, 1, "resolved", "a in 1 turns, by x at high effort", T0 - HOUR),
      ],
      (a) =>
        Effect.gen(function* () {
          const s = jsonOf(yield* a.fetch(get("/api/w/1/history/stats?days=30", COOKIE)));
          expect(s.llms.map((l: Json) => l.model)).toEqual(["x", "y"]);
        }),
    ),
  );

  it.effect("with billing off, no seat is freed", () => {
    const a = app({ stripe: Stripe.off });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const billing = yield* Billing;
        yield* billing.addSeat(1, "ada", T0);
        const res = yield* a.fetch(
          req("DELETE", "/api/w/1/billing/seats/ada", { headers: COOKIE }),
        );
        expect([res.status, res.text]).toEqual([404, "billing is off"]);
        expect(yield* billing.seatCount(1)).toBe(1);
      }),
    );
  });

  it.effect("the plan lists its seats a page at a time, up to the cap, and says it stopped", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`WITH RECURSIVE s(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM s WHERE v < 1500)
          INSERT INTO seats (installation_id, login, added_at)
          SELECT 1, printf('dev-%06d', v), 0 FROM s`;
        const listed = () =>
          Effect.map(
            a.fetch(get("/api/w/1/billing", COOKIE)),
            (r) => jsonOf(r).seats as Array<string>,
          );
        const some = yield* listed();
        expect([some.length, some[0], some.at(-1)]).toEqual([1500, "dev-000001", "dev-001500"]);
        expect(a.logs.some((l) => l.includes("lists only the first seats"))).toBe(false);
        yield* sql`WITH RECURSIVE s(v) AS (SELECT 1501 UNION ALL SELECT v + 1 FROM s WHERE v < 10050)
          INSERT INTO seats (installation_id, login, added_at)
          SELECT 1, printf('dev-%06d', v), 0 FROM s`;
        const capped = yield* listed();
        expect([capped.length, capped.at(-1)]).toEqual([10_000, "dev-010000"]);
        expect(a.logs.some((l) => l.includes("lists only the first seats"))).toBe(true);
      }),
    );
  });

  it.effect("Stripe failing under the webhook is a 500, so Stripe sends it again", () => {
    const f = new FakeStripe().fail(() => true, { kind: "outage", status: 503 }, 99);
    f.addSubscription({ id: "sub_1", metadata: { installation_id: "1" } });
    const a = app({ stripeApi: f });
    return a.run(
      Effect.gen(function* () {
        const e = f.event(
          { type: "customer.subscription.deleted", data: { object: { id: "sub_1" } } },
          T0_SECS,
        );
        const res = yield* a
          .fetch(
            req("POST", "/webhooks/stripe", {
              headers: { "stripe-signature": e.signature },
              body: e.body,
            }),
          )
          .pipe(passingTime);
        expect(res.status).toBe(500);
        expect(yield* (yield* Billing).subscription(1)).toEqual(Option.none());
      }),
    );
  });
});

/**
 * GitHub as `support.ts`'s, the user reading `names` in installation 1, 100 a page, each with the
 * id `first` and on.
 */
const reading =
  (names: ReadonlyArray<string>, first = 1000) =>
  (call: Call): Scripted => {
    if (!call.path.startsWith("/user/installations/1/repositories")) return github(call);
    const page = Number(new URL(call.path, "http://x").searchParams.get("page") ?? "1");
    return [
      200,
      "",
      JSON.stringify({
        total_count: names.length,
        repositories: names
          .slice((page - 1) * 100, page * 100)
          .map((full_name) => ({ id: first + names.indexOf(full_name), full_name })),
      }),
    ];
  };

describe("round 2", () => {
  it.effect("a repo asked for by name is in its own statistics, past the 200 largest", () => {
    const names = Array.from({ length: 205 }, (_, i) => `o/repo-${String(i + 1).padStart(3, "0")}`);
    const a = app({ github: reading(names) });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const rows: Array<Parameters<typeof project>[0][number]> = [];
        for (const [i, name] of names.entries()) {
          yield* known(1, 1000 + i, name);
          // The last repo has the fewest exits: one now, one in the window before.
          const n = name === "o/repo-205" ? 1 : 3;
          for (let k = 0; k < n; k++) {
            for (const back of [HOUR, 31 * 24 * HOUR]) {
              rows.push(
                exitRow({ installationId: 1, repoId: 1000 + i }, rows.length + 1, {
                  pr: k + 1,
                  outcome: "merged",
                  at: T0 - back - k * MIN,
                  summary: summaryOf("x", null),
                  enqueuedAt: T0 - back - k * MIN - 60_000,
                }),
              );
            }
          }
        }
        yield* project(rows);
        const stats = (q: string) =>
          Effect.map(a.fetch(get(`/api/w/1/history/stats?days=30${q}`, COOKIE)), jsonOf);
        const all = yield* stats("");
        // Without a repo, the 200 largest and every repo's together, as before.
        expect(all.current.length).toBe(201);
        expect(all.current.some((r: Json) => r.repo === "o/repo-205")).toBe(false);
        const one = yield* stats("&repo=o/repo-205");
        for (const period of ["current", "previous"] as const) {
          const row = one[period].find((r: Json) => r.repo === "o/repo-205");
          expect([period, row?.merged, row?.p50_secs]).toEqual([period, 1, 60]);
          // In its place by name, and every repo's together still last.
          const repos = one[period].map((r: Json) => r.repo);
          expect(repos.at(-2)).toBe("o/repo-205");
          expect(repos.at(-1)).toBe(null);
          expect(one[period].at(-1).merged).toBe(3 * 204 + 1);
        }
      }),
    );
  });

  it.effect("billing is on only with all three of Stripe's bindings", () =>
    Effect.gen(function* () {
      const read = (env: Record<string, string>) =>
        Effect.result(
          Effect.flatMap(Layer.build(Stripe.layerConfig), (c) =>
            Effect.succeed(Option.isSome(Context.get(c, Stripe))),
          ).pipe(
            Effect.scoped,
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          ),
        );
      const all = {
        MERGELOOP_STRIPE_SECRET_KEY: "sk",
        MERGELOOP_STRIPE_WEBHOOK_SECRET: "wh",
        MERGELOOP_STRIPE_PRICE: "p",
      };
      expect(yield* read({})).toEqual(Result.succeed(false));
      expect(yield* read(all)).toEqual(Result.succeed(true));
      for (const name of Object.keys(all)) {
        const { [name]: _, ...two } = all as Record<string, string>;
        const r = yield* read(two);
        expect([name, Result.isFailure(r)]).toEqual([name, true]);
      }
    }),
  );

  it.effect("repos and developers are listed without regard to ASCII case", () => {
    const names = ["o/B", "o/Api", "o/a-b"];
    const a = app({ github: reading(names, 2000) });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const rows: Array<Parameters<typeof project>[0][number]> = [];
        for (const [i, name] of names.entries()) {
          yield* known(1, 2000 + i, name);
          for (const [k, login] of ["Zed", "amy", "Bob"].entries()) {
            rows.push(
              exitRow({ installationId: 1, repoId: 2000 + i }, k + 1, {
                pr: k + 1,
                outcome: "merged",
                at: T0 - HOUR,
                summary: summaryOf("x", { login, avatarUrl: "", bot: false }),
              }),
            );
          }
        }
        yield* project(rows);
        const s = jsonOf(yield* a.fetch(get("/api/w/1/history/stats?days=30", COOKIE)));
        expect(s.current.map((r: Json) => r.repo)).toEqual(["o/a-b", "o/Api", "o/B", null]);
        expect(s.developers.map((d: Json) => d.author.login)).toEqual(["amy", "Bob", "Zed"]);
      }),
    );
  });

  it.effect("an exit shows how it left and its time in each step, in the queue's order", () =>
    withHistory(
      [
        ...["merged", "ejected", "dequeued", "cancelled", "merged-outside"].map((outcome, i) =>
          exitRow(OR, i + 1, {
            pr: i + 1,
            outcome,
            at: T0 - (5 - i) * HOUR,
            summary: summaryOf(outcome, null),
            enqueuedAt: T0 - 10 * HOUR,
            steps: { fixing: 4.5, waiting: 1.25, checks: 2 },
          }),
        ),
      ],
      (a) =>
        Effect.gen(function* () {
          const p = jsonOf(yield* a.fetch(get("/api/w/1/history?days=30", COOKIE)));
          expect(p.exits.map((e: Json) => [e.title, e.outcome])).toEqual([
            ["merged-outside", "removed"],
            ["cancelled", "removed"],
            ["dequeued", "removed"],
            ["ejected", "ejected"],
            ["merged", "merged"],
          ]);
          expect(p.exits[0].steps).toEqual([
            { step: "waiting", secs: 1.25 },
            { step: "checks", secs: 2 },
            { step: "fixing", secs: 4.5 },
          ]);
          expect(p.exits[0].enqueued_at).toBe(new Date(T0 - 10 * HOUR).toISOString());
        }),
    ),
  );

  it.effect("a checkout counts this workspace's seats only", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* (yield* Workspaces).saveWorkspaces(
          [{ installationId: 1, account: "acme", accountType: "Organization", avatarUrl: "" }],
          T0,
        );
        const billing = yield* Billing;
        for (const login of ["ada", "bob", "cy"]) yield* billing.addSeat(2, login, T0);
        yield* billing.addSeat(1, "dee", T0);
        yield* billing.addSeat(1, "eve", T0);
        const res = yield* a.fetch(req("POST", "/api/w/1/billing/checkout", { headers: COOKIE }));
        expect(res.status).toBe(200);
        const made = a.stripe.calls.filter(
          (c) => c.method === "POST" && c.path === "/v1/checkout/sessions",
        );
        const form = new URLSearchParams(made[0]?.body);
        expect([
          made.length,
          form.get("line_items[0][quantity]"),
          form.get("client_reference_id"),
        ]).toEqual([1, "2", "1"]);
        expect(a.stripe.open(T0).length).toBe(1);
      }),
    );
  });

  it.effect("Stripe's webhook past its body limit is 413, and saves nothing", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const event = JSON.stringify({
          type: "customer.subscription.updated",
          data: { object: { id: "sub_1", pad: "x".repeat(2 * 1024 * 1024) } },
        });
        const res = yield* a.fetch(
          req("POST", "/webhooks/stripe", {
            headers: { "stripe-signature": "t=1,v1=good" },
            body: event,
          }),
        );
        expect([res.status, res.text]).toEqual([
          413,
          "Failed to buffer the request body: length limit exceeded",
        ]);
        expect(a.stripe.calls).toEqual([]);
        expect(yield* (yield* Billing).subscription(1)).toEqual(Option.none());
      }),
    );
  });

  it.effect(
    "the asked repo's row is read once more only when a period cut it, and listed once",
    () => {
      const names = Array.from(
        { length: 205 },
        (_, i) => `o/repo-${String(i + 1).padStart(3, "0")}`,
      );
      let reads = 0;
      const counting = Layer.effect(
        QueueHandlers,
        Effect.zipWith(
          Effect.zip(Effect.zip(History, QueueLanes), GitHubAccess),
          PullStatus,
          ([[h, lanes], access], status) =>
            queuePort(
              {
                ...h,
                exitStats: (...args) => {
                  reads++;
                  return h.exitStats(...args);
                },
              },
              lanes,
              status,
              access,
            ),
        ),
      ) as unknown as Layer.Layer<never, never, never>;
      const a = app({ github: reading(names), ports: { queue: counting } });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          const rows: Array<Parameters<typeof project>[0][number]> = [];
          for (const [i, name] of names.entries()) {
            yield* known(1, 1000 + i, name);
            const n = name === "o/repo-205" ? 1 : 3;
            for (let k = 0; k < n; k++) {
              for (const back of [HOUR, 31 * 24 * HOUR]) {
                rows.push(
                  exitRow({ installationId: 1, repoId: 1000 + i }, rows.length + 1, {
                    pr: k + 1,
                    outcome: "merged",
                    at: T0 - back - k * MIN,
                    summary: summaryOf("x", null),
                  }),
                );
              }
            }
          }
          yield* project(rows);
          const asked = (q: string) =>
            Effect.gen(function* () {
              reads = 0;
              const s = jsonOf(yield* a.fetch(get(`/api/w/1/history/stats?days=30${q}`, COOKIE)));
              return { reads, s };
            });
          expect((yield* asked("")).reads).toBe(2);
          // Kept in both periods: no read more, and its row once.
          const kept = yield* asked("&repo=o/repo-010");
          expect(kept.reads).toBe(2);
          for (const period of ["current", "previous"] as const) {
            expect(kept.s[period].filter((r: Json) => r.repo === "o/repo-010").length).toBe(1);
          }
          // Cut from both: one read more for each.
          expect((yield* asked("&repo=o/repo-205")).reads).toBe(4);
        }),
      );
    },
  );

  it.effect(
    "nothing cut, an asked repo with no exit of the window is read no more, and has no row",
    () => {
      let reads = 0;
      const counting = Layer.effect(
        QueueHandlers,
        Effect.zipWith(
          Effect.zip(Effect.zip(History, QueueLanes), GitHubAccess),
          PullStatus,
          ([[h, lanes], access], status) =>
            queuePort(
              {
                ...h,
                exitStats: (...args) => {
                  reads++;
                  return h.exitStats(...args);
                },
              },
              lanes,
              status,
              access,
            ),
        ),
      ) as unknown as Layer.Layer<never, never, never>;
      const a = app({ github: reading(["o/busy", "o/quiet"], 3001), ports: { queue: counting } });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, 3001, "o/busy");
          yield* known(1, 3002, "o/quiet");
          yield* project([
            exitRow({ installationId: 1, repoId: 3001 }, 1, {
              pr: 1,
              outcome: "merged",
              at: T0 - HOUR,
              summary: summaryOf("x", null),
            }),
          ]);
          const s = jsonOf(
            yield* a.fetch(get("/api/w/1/history/stats?days=30&repo=o/quiet", COOKIE)),
          );
          expect(reads).toBe(2);
          expect(s.current.map((r: Json) => r.repo)).toEqual(["o/busy", null]);
        }),
      );
    },
  );
});
