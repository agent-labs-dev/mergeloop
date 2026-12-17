// The queue's billing gate, as the Rust's `crates/billing` answers it: a private repo needs a live
// subscription, a public one holds over the fair-use hour; seats are taken as PRs join; a job counts
// from its start and is taken back only when the proxy's record says the provider would not run it.
// Self-hosted, billing is off: everything passes, nothing is counted. Hosted, a plan that cannot be
// read is a failure, never an answer.
import { describe, expect, it } from "@effect/vitest";
import { StoreError } from "@mergeloop/store/errors";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  Access,
  countKey,
  FAIR_USE_JOBS,
  FAIR_USE_PRS,
  type Held,
  Plans,
  type PlansShape,
  ProviderVerdict,
  QueueBilling,
  type QueueBillingShape,
} from "../src/index.ts";

const NOW = 1_793_275_200_000;
const HOUR = 60 * 60 * 1000;
const URL = "https://mergeloop.test/";

/** The plans of one test: a subscription, seats, and fair-use rows, in memory. */
const memoryPlans = () => {
  const state = {
    subscription: Option.none<{ status: string; trialEnd: Option.Option<number> }>(),
    seats: new Set<string>(),
    uses: [] as Array<{ installation: number; kind: "pr" | "job"; at: number; key: string | null }>,
    down: false,
    reads: 0,
  };
  const up = <A>(f: () => A) =>
    Effect.suspend(() =>
      state.down ? Effect.fail(new StoreError({ message: "D1 is unreachable" })) : Effect.sync(f),
    );
  const plans: PlansShape = {
    subscription: () =>
      up(() => {
        state.reads++;
        return state.subscription;
      }),
    addSeat: (_, login) =>
      up(() => {
        const had = state.seats.has(login.toLowerCase());
        state.seats.add(login.toLowerCase());
        return !had;
      }),
    countOnce: (installation, kind, key, at) =>
      up(() => {
        if (
          state.uses.some(
            (u) => u.installation === installation && u.kind === kind && u.key === key,
          )
        )
          return false;
        state.uses.push({ installation, kind, at, key });
        return true;
      }),
    uncount: (installation, kind, key) =>
      up(() => {
        const i = state.uses.findIndex(
          (u) => u.installation === installation && u.kind === kind && u.key === key,
        );
        if (i === -1) return false;
        state.uses.splice(i, 1);
        return true;
      }),
    usedSince: (installation, kind, since) =>
      up(
        () =>
          state.uses.filter(
            (u) => u.installation === installation && u.kind === kind && u.at >= since,
          ).length,
      ),
  };
  return { state, plans };
};

/** What the proxy's record says of each job: whether the provider would not run it. */
const verdicts = (notRun: ReadonlySet<string>) =>
  Layer.succeed(
    ProviderVerdict,
    ProviderVerdict.of({ notRun: (_, key) => Effect.succeed(notRun.has(key)) }),
  );

const hosted = (plans: PlansShape, notRun: ReadonlySet<string> = new Set()) =>
  QueueBilling.layer({ publicUrl: URL }).pipe(
    Layer.provide(Layer.succeed(Plans, Plans.of(plans))),
    Layer.provide(verdicts(notRun)),
  );

const gate = <A, E>(f: (b: QueueBillingShape) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    return yield* f(yield* QueueBilling);
  });

const reason = (h: Option.Option<Held>) => Option.map(h, (x) => x.reason.kind);

/** The tag of an exit's failure, or "none": an exit that answered, or a defect. */
const failure = (e: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(e)
    ? Option.match(Cause.findErrorOption(e.cause), {
        onNone: () => "none",
        onSome: (x) => (x as { _tag?: string })._tag ?? "none",
      })
    : "none";

describe("the Rust's billing tests, ported by name", () => {
  it("a_subscription_is_live_while_trialing_or_paying", () => {
    expect(Access.of(Option.none())).toEqual({ _tag: "None", tried: false });
    expect(Access.of(Option.some({ status: "trialing", trialEnd: Option.some(NOW) }))).toEqual({
      _tag: "Trial",
      endsAt: NOW,
    });
    for (const status of ["active", "past_due"])
      expect([status, Access.of(Option.some({ status, trialEnd: Option.none() }))]).toEqual([
        status,
        { _tag: "Subscribed" },
      ]);
    for (const status of ["canceled", "unpaid", "paused", "incomplete", "incomplete_expired"])
      expect([status, Access.of(Option.some({ status, trialEnd: Option.none() }))]).toEqual([
        status,
        { _tag: "None", tried: true },
      ]);
  });

  it.effect("fair_use_holds_at_either_limit", () => {
    const { state, plans } = memoryPlans();
    const at = (n: number, kind: "pr" | "job") => {
      for (let i = 0; i < n; i++)
        state.uses.push({ installation: 1, kind, at: NOW - 1000, key: `${kind}${i}` });
    };
    return Effect.gen(function* () {
      at(FAIR_USE_PRS - 1, "pr");
      at(FAIR_USE_JOBS - 1, "job");
      expect(yield* gate((b) => b.gate(1, "o", false))).toEqual(Option.none());
      at(1, "pr");
      expect(reason(yield* gate((b) => b.gate(1, "o", false)))).toEqual(
        Option.some("fair_use_limit"),
      );
      state.uses = [];
      at(FAIR_USE_JOBS, "job");
      expect(reason(yield* gate((b) => b.gate(1, "o", false)))).toEqual(
        Option.some("fair_use_limit"),
      );
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("a_private_repo_holds_until_subscribed", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      const held = Option.getOrThrow(yield* gate((b) => b.gate(1, "o", true)));
      expect(held.reason).toEqual({ kind: "no_subscription" });
      expect(held.comment).toContain("free trial of 14 days");
      expect(held.comment).toContain("https://mergeloop.test/o/settings");
      // Public repos stay free.
      expect(yield* gate((b) => b.gate(1, "o", false))).toEqual(Option.none());
      state.subscription = Option.some({ status: "trialing", trialEnd: Option.some(NOW) });
      expect(yield* gate((b) => b.gate(1, "o", true))).toEqual(Option.none());
      state.subscription = Option.some({ status: "canceled", trialEnd: Option.none() });
      const ended = Option.getOrThrow(yield* gate((b) => b.gate(1, "o", true)));
      expect(ended.comment).toContain("has ended");
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("private_repo_authors_take_seats_until_freed", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      // Before a subscription, so it starts with them.
      yield* gate((b) => b.queued(1, true, ["bob", "ada"], "pr:9:1:a"));
      yield* gate((b) => b.queued(1, true, ["bob"], "pr:9:2:b"));
      // Public repos count toward fair use, not seats.
      yield* gate((b) => b.queued(1, false, ["cy"], "pr:8:3:c"));
      expect([...state.seats].sort()).toEqual(["ada", "bob"]);
      expect(state.uses.map((u) => u.kind)).toEqual(["pr"]);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("public_repos_hold_once_the_hour_is_full", () => {
    const { plans } = memoryPlans();
    return Effect.gen(function* () {
      for (let i = 0; i < FAIR_USE_JOBS; i++) {
        yield* TestClock.setTime(NOW - HOUR + 1000 + i * 1000);
        yield* (yield* QueueBilling).jobStarted(1, false, `job:${i}`);
        // Private repos' jobs are paid for.
        yield* (yield* QueueBilling).jobStarted(2, true, `job:p${i}`);
      }
      expect(reason(yield* gate((b) => b.gate(1, "o", false)))).toEqual(
        Option.some("fair_use_limit"),
      );
      expect(yield* gate((b) => b.gate(2, "p", false))).toEqual(Option.none());
      // An hour after the first job, the window has room again.
      yield* TestClock.setTime(NOW + 2000);
      expect(yield* (yield* QueueBilling).gate(1, "o", false)).toEqual(Option.none());
    }).pipe(Effect.provide(hosted(plans)));
  });
});

describe("the gate, state by state", () => {
  const states: ReadonlyArray<[string | null, "pass" | "trial" | "ended"]> = [
    [null, "trial"],
    ["trialing", "pass"],
    ["active", "pass"],
    ["past_due", "pass"],
    ["canceled", "ended"],
    ["unpaid", "ended"],
    ["incomplete", "ended"],
    ["incomplete_expired", "ended"],
    ["paused", "ended"],
  ];

  it.effect(
    "answers a private repo by the subscription read now, and a public one by the hour alone",
    () => {
      const { state, plans } = memoryPlans();
      return Effect.gen(function* () {
        for (const [status, answer] of states) {
          state.subscription =
            status === null
              ? Option.none()
              : Option.some({ status, trialEnd: Option.some(NOW + HOUR) });
          const held = yield* gate((b) => b.gate(1, "o", true));
          const said =
            answer === "pass"
              ? "pass"
              : Option.getOrThrow(held).comment.includes("free trial")
                ? "trial"
                : "ended";
          expect([status, said]).toEqual([status, answer]);
          // A public repo never needs a subscription.
          expect([status, yield* gate((b) => b.gate(1, "o", false))]).toEqual([
            status,
            Option.none(),
          ]);
        }
      }).pipe(Effect.provide(hosted(plans)));
    },
  );

  it.effect("keeps the Rust's words, for the PR's comment", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      expect(Option.getOrThrow(yield* gate((b) => b.gate(1, "o", true))).comment).toBe(
        "On hold: MergeLoop on private repos needs a subscription. Start a free trial of 14 days in the [dashboard](https://mergeloop.test/o/settings), with no card. Public repos stay free, and private ones cost $15 a month per seat: a developer whose PRs MergeLoop queues. It keeps its place in the queue, and goes on once subscribed.",
      );
      state.subscription = Option.some({ status: "canceled", trialEnd: Option.none() });
      expect(Option.getOrThrow(yield* gate((b) => b.gate(1, "o", true))).comment).toBe(
        "On hold: the MergeLoop subscription for private repos has ended. Subscribe again in the [dashboard](https://mergeloop.test/o/settings). Public repos stay free, and private ones cost $15 a month per seat: a developer whose PRs MergeLoop queues. It keeps its place in the queue, and goes on once subscribed.",
      );
      for (let i = 0; i < FAIR_USE_PRS; i++)
        state.uses.push({ installation: 1, kind: "pr", at: NOW, key: `p${i}` });
      expect(Option.getOrThrow(yield* gate((b) => b.gate(1, "o", false))).comment).toBe(
        "On hold: `o`'s public repos queued 100 PRs, or ran 50 jobs, in the last hour: MergeLoop's fair-use limit. It keeps its place in the queue, and goes on once the last hour is under the limit.",
      );
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("reads the plan at the moment of the question, every time", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      state.subscription = Option.some({ status: "active", trialEnd: Option.none() });
      expect(yield* gate((b) => b.gate(1, "o", true))).toEqual(Option.none());
      state.subscription = Option.some({ status: "canceled", trialEnd: Option.none() });
      expect(reason(yield* gate((b) => b.gate(1, "o", true)))).toEqual(
        Option.some("no_subscription"),
      );
      expect(state.reads).toBe(2);
    }).pipe(Effect.provide(hosted(plans)));
  });
});

describe("self-hosted, billing off", () => {
  it.effect("passes everything and counts nothing", () =>
    Effect.gen(function* () {
      const b = yield* QueueBilling;
      expect(yield* b.gate(1, "o", true)).toEqual(Option.none());
      expect(yield* b.gate(1, "o", false)).toEqual(Option.none());
      yield* b.queued(1, true, ["ada"], "k");
      yield* b.jobStarted(1, false, "j");
      yield* b.jobEnded(1, false, "j");
    }).pipe(Effect.provide(QueueBilling.off)),
  );
});

describe("counting, exact enough for money", () => {
  it.effect("a replayed start or a retried step counts once", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      for (let i = 0; i < 3; i++) yield* gate((b) => b.jobStarted(1, false, "job:7"));
      for (let i = 0; i < 3; i++) yield* gate((b) => b.queued(1, false, ["ada"], "pr:1:5:abc"));
      expect(state.uses.map((u) => [u.kind, u.key])).toEqual([
        ["job", yield* countKey("job:7")],
        ["pr", yield* countKey("pr:1:5:abc")],
      ]);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect(
    "a job is taken back only when the proxy's record says the provider would not run it",
    () => {
      const { state, plans } = memoryPlans();
      return Effect.gen(function* () {
        yield* gate((b) => b.jobStarted(1, false, "ran"));
        yield* gate((b) => b.jobStarted(1, false, "refused"));
        yield* gate((b) => b.jobEnded(1, false, "ran"));
        yield* gate((b) => b.jobEnded(1, false, "refused"));
        // Told again, as a retried step: nothing more is taken back.
        yield* gate((b) => b.jobEnded(1, false, "refused"));
        expect(state.uses.map((u) => u.key)).toEqual([yield* countKey("ran")]);
      }).pipe(Effect.provide(hosted(plans, new Set(["refused"]))));
    },
  );
});

describe("a plan that cannot be read, hosted", () => {
  it.effect("is a failure the loop sees, never an answer: nothing opens, nothing is held", () => {
    const { state, plans } = memoryPlans();
    state.down = true;
    return Effect.gen(function* () {
      for (const isPrivate of [true, false]) {
        const r = yield* Effect.exit(gate((b) => b.gate(1, "o", isPrivate)));
        expect([isPrivate, failure(r)]).toEqual([isPrivate, "BillingUnavailable"]);
      }
      // So is a count it cannot make or take back, on a public repo.
      for (const step of [
        (b: QueueBillingShape) => b.queued(1, false, ["ada"], "pr:o/r:1:a"),
        (b: QueueBillingShape) => b.queued(1, true, ["ada"], "pr:o/p:1:a"),
        (b: QueueBillingShape) => b.jobStarted(1, false, "started"),
        (b: QueueBillingShape) => b.jobEnded(1, false, "j"),
      ])
        expect(failure(yield* Effect.exit(gate(step)))).toBe("BillingUnavailable");
    }).pipe(Effect.provide(hosted(plans, new Set(["j"]))));
  });

  it.effect("a refund the proxy's record cannot give is a failure, not a lost refund", () => {
    const { state, plans } = memoryPlans();
    // The record is reachable as the job starts, and not when it ends.
    let unreachable = false;
    const down = Layer.succeed(
      ProviderVerdict,
      ProviderVerdict.of({
        notRun: () =>
          unreachable
            ? Effect.fail(new StoreError({ message: "the record is unreachable" }))
            : Effect.succeed(false),
      }),
    );
    return Effect.gen(function* () {
      yield* gate((b) => b.jobStarted(1, false, "j"));
      unreachable = true;
      expect(failure(yield* Effect.exit(gate((b) => b.jobEnded(1, false, "j"))))).toBe(
        "BillingUnavailable",
      );
      expect(state.uses.length).toBe(1);
    }).pipe(
      Effect.provide(
        QueueBilling.layer({ publicUrl: URL }).pipe(
          Layer.provide(Layer.succeed(Plans, Plans.of(plans))),
          Layer.provide(down),
        ),
      ),
    );
  });
});

describe("edges the review found open", () => {
  it.effect("a trial Stripe still calls trialing passes, though its end has passed", () => {
    const { state, plans } = memoryPlans();
    // Stripe ends the trial with an event; until it comes, its status is the truth.
    state.subscription = Option.some({ status: "trialing", trialEnd: Option.some(NOW - HOUR) });
    return Effect.gen(function* () {
      expect(yield* gate((b) => b.gate(1, "o", true))).toEqual(Option.none());
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("a use exactly an hour old still counts, as the Rust's `at >= since`", () => {
    const { state, plans } = memoryPlans();
    for (let i = 0; i < FAIR_USE_PRS - 1; i++)
      state.uses.push({ installation: 1, kind: "pr", at: NOW - 1, key: `p${i}` });
    state.uses.push({ installation: 1, kind: "pr", at: NOW - HOUR, key: "edge" });
    return Effect.gen(function* () {
      expect(reason(yield* gate((b) => b.gate(1, "o", false)))).toEqual(
        Option.some("fair_use_limit"),
      );
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("a private repo's job asks the proxy's record nothing, and counts nothing", () => {
    const { state, plans } = memoryPlans();
    let asked = 0;
    const counting = Layer.succeed(
      ProviderVerdict,
      ProviderVerdict.of({
        notRun: () =>
          Effect.sync(() => {
            asked++;
            return true;
          }),
      }),
    );
    // A public job of the same key, which a private end must not take back.
    state.uses.push({ installation: 1, kind: "job", at: NOW, key: "j" });
    return Effect.gen(function* () {
      yield* gate((b) => b.jobStarted(1, true, "j"));
      yield* gate((b) => b.jobEnded(1, true, "j"));
      expect([asked, state.uses.length]).toEqual([0, 1]);
      // With D1 down too, a private repo's job is no failure: it touches nothing.
      state.down = true;
      yield* gate((b) => b.jobStarted(1, true, "k"));
      yield* gate((b) => b.jobEnded(1, true, "k"));
    }).pipe(
      Effect.provide(
        QueueBilling.layer({ publicUrl: URL }).pipe(
          Layer.provide(Layer.succeed(Plans, Plans.of(plans))),
          Layer.provide(counting),
        ),
      ),
    );
  });

  it.effect("links the dashboard once, however many slashes end the public URL", () => {
    const { plans } = memoryPlans();
    return Effect.gen(function* () {
      const held = Option.getOrThrow(yield* gate((b) => b.gate(1, "o", true)));
      expect(held.comment).toContain("(https://mergeloop.test/o/settings)");
    }).pipe(
      Effect.provide(
        QueueBilling.layer({ publicUrl: "https://mergeloop.test///" }).pipe(
          Layer.provide(Layer.succeed(Plans, Plans.of(plans))),
          Layer.provide(verdicts(new Set())),
        ),
      ),
    );
  });
});

/** The same assertions, against gates that are wrong in one way each: each must fail them. */
describe("wrong gates in the fixtures", () => {
  const failsOn = (
    b: QueueBillingShape,
    assertion: (b: QueueBillingShape) => Effect.Effect<void, unknown>,
  ) =>
    Effect.gen(function* () {
      const r = yield* Effect.exit(assertion(b));
      return r._tag === "Failure";
    });

  /** The assertion every gate below must pass: D1 down is a failure, never an answer. */
  const failsWhenDown = (b: QueueBillingShape) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      for (const isPrivate of [true, false]) {
        const r = yield* Effect.exit(b.gate(1, "o", isPrivate));
        if (failure(r) !== "BillingUnavailable") yield* Effect.fail("answered");
      }
    });

  it.effect("one that passes when D1 is down", () => {
    const { state, plans } = memoryPlans();
    state.down = true;
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      const wrong: QueueBillingShape = {
        ...real,
        gate: (...a) => real.gate(...a).pipe(Effect.orElseSucceed(() => Option.none())),
      };
      expect(yield* failsOn(real, failsWhenDown)).toBe(false);
      expect(yield* failsOn(wrong, failsWhenDown)).toBe(true);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("one that holds under a reason that is not so when D1 is down", () => {
    const { state, plans } = memoryPlans();
    state.down = true;
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      const wrong: QueueBillingShape = {
        ...real,
        gate: (installationId, account, isPrivate) =>
          real.gate(installationId, account, isPrivate).pipe(
            Effect.orElseSucceed(() =>
              Option.some<Held>({
                reason: isPrivate ? { kind: "no_subscription" } : { kind: "fair_use_limit" },
                comment: "On hold: the plan could not be read.",
              }),
            ),
          ),
      };
      expect(yield* failsOn(real, failsWhenDown)).toBe(false);
      expect(yield* failsOn(wrong, failsWhenDown)).toBe(true);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("one that ends a trial by the clock, not by Stripe", () => {
    const { state, plans } = memoryPlans();
    state.subscription = Option.some({ status: "trialing", trialEnd: Option.some(NOW - 1) });
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      const wrong: QueueBillingShape = {
        ...real,
        gate: (installationId, account, isPrivate) =>
          Effect.gen(function* () {
            const s = yield* Effect.orDie(plans.subscription(installationId));
            const ended =
              Option.isSome(s) &&
              s.value.status === "trialing" &&
              Option.getOrElse(s.value.trialEnd, () => 0) < NOW;
            return ended
              ? Option.some<Held>({ reason: { kind: "no_subscription" }, comment: "ended" })
              : yield* real.gate(installationId, account, isPrivate);
          }),
      };
      const passesTrial = (b: QueueBillingShape) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          if (Option.isSome(yield* b.gate(1, "o", true))) yield* Effect.fail("held");
        });
      expect(yield* failsOn(real, passesTrial)).toBe(false);
      expect(yield* failsOn(wrong, passesTrial)).toBe(true);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("one that lets an enqueue go on uncounted when D1 is down", () => {
    const { state, plans } = memoryPlans();
    state.down = true;
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      const wrong: QueueBillingShape = {
        ...real,
        queued: (...a) => real.queued(...a).pipe(Effect.ignore),
      };
      const failsUncounted = (b: QueueBillingShape) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          for (const isPrivate of [true, false]) {
            const r = yield* Effect.exit(b.queued(1, isPrivate, ["ada"], "pr:o/r:1:a"));
            if (failure(r) !== "BillingUnavailable") yield* Effect.fail("went on uncounted");
          }
        });
      expect(yield* failsOn(real, failsUncounted)).toBe(false);
      expect(yield* failsOn(wrong, failsUncounted)).toBe(true);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("one that takes back a private repo's job by a public one's key", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      const wrong: QueueBillingShape = {
        ...real,
        jobEnded: (i, _, key) => real.jobEnded(i, false, key),
      };
      const keepsPublic = (b: QueueBillingShape) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          state.uses = [{ installation: 1, kind: "job", at: NOW, key: yield* countKey("j") }];
          yield* b.jobEnded(1, true, "j");
          if (state.uses.length !== 1) yield* Effect.fail("taken back");
        });
      expect(yield* failsOn(real, keepsPublic)).toBe(false);
      expect(yield* failsOn(wrong, keepsPublic)).toBe(true);
    }).pipe(Effect.provide(hosted(plans, new Set(["j"]))));
  });

  it.effect("one that counts a replayed start twice", () => {
    const { state, plans } = memoryPlans();
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      let n = 0;
      const wrong: QueueBillingShape = {
        ...real,
        jobStarted: (i, p, key) => real.jobStarted(i, p, `${key}#${n++}`),
      };
      const countsOnce = (b: QueueBillingShape) =>
        Effect.gen(function* () {
          state.uses = [];
          yield* b.jobStarted(1, false, "job:7");
          yield* b.jobStarted(1, false, "job:7");
          if (state.uses.length !== 1) yield* Effect.fail("counted twice");
        });
      expect(yield* failsOn(real, countsOnce)).toBe(false);
      expect(yield* failsOn(wrong, countsOnce)).toBe(true);
    }).pipe(Effect.provide(hosted(plans)));
  });

  it.effect("one that reads the session's idea of the plan", () => {
    const { state, plans } = memoryPlans();
    // The session said "subscribed" when it was made; Stripe has since cancelled.
    const session = { plan: "subscribed" };
    state.subscription = Option.some({ status: "canceled", trialEnd: Option.none() });
    return Effect.gen(function* () {
      const real = yield* QueueBilling;
      const wrong: QueueBillingShape = {
        ...real,
        gate: (...a) => (session.plan === "subscribed" ? Effect.succeedNone : real.gate(...a)),
      };
      const holdsCancelled = (b: QueueBillingShape) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW);
          if (Option.isNone(yield* b.gate(1, "o", true))) yield* Effect.fail("opened");
        });
      expect(yield* failsOn(real, holdsCancelled)).toBe(false);
      expect(yield* failsOn(wrong, holdsCancelled)).toBe(true);
    }).pipe(Effect.provide(hosted(plans)));
  });
});
