// The seven billing tests of `crates/mergepatrol/src/queue/loop_tests.rs`, test for test, against
// the real gate (`@mergeloop/billing`'s `QueueBilling.layer` through `forQueue`, the queue's
// `Billing` seam), over plans kept in memory as the Rust's test `Plans` keeps them; and the plan's
// store unreachable, through the loop.
import { describe, expect } from "@effect/vitest";
import { forQueue, Plans, ProviderVerdict, QueueBilling } from "@mergeloop/billing";
import { PullRequest } from "@mergeloop/github";
import { Builders, Queue } from "@mergeloop/queue";
import { RepoStore, StoreError } from "@mergeloop/store";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { test } from "../support/conformance.ts";
import { Fake, type State } from "../support/FakeGitHub.ts";
import { Run } from "../support/Run.ts";

const FAIR_USE_PRS = 100;

/** The Rust test's `Plans`: a subscription or none, seats in the order taken, fair-use rows. */
class MemoryPlans {
  live = false;
  /** D1 unreachable: for reads (the plan, the counts), or for writes (a seat, a count). */
  readsDown = false;
  writesDown = false;
  seats: Array<string> = [];
  fairUse: Array<{ kind: "pr" | "job"; at: number; key: string }> = [];
  subscribe() {
    this.live = true;
  }
  private read<A>(f: () => A) {
    return Effect.suspend(() =>
      this.readsDown
        ? Effect.fail(new StoreError({ message: "D1 is unreachable" }))
        : Effect.sync(f),
    );
  }
  private write<A>(f: () => A) {
    return Effect.suspend(() =>
      this.writesDown
        ? Effect.fail(new StoreError({ message: "D1 is unreachable" }))
        : Effect.sync(f),
    );
  }
  readonly service = Plans.of({
    subscription: () =>
      this.read(() =>
        this.live ? Option.some({ status: "active", trialEnd: Option.none() }) : Option.none(),
      ),
    addSeat: (_, login) =>
      this.write(() => {
        if (this.seats.includes(login)) return false;
        this.seats.push(login);
        return true;
      }),
    countOnce: (_, kind, key, at) =>
      this.write(() => {
        if (this.fairUse.some((r) => r.kind === kind && r.key === key)) return false;
        this.fairUse.push({ kind, at, key });
        return true;
      }),
    uncount: (_, kind, key) =>
      this.write(() => {
        const i = this.fairUse.findIndex((r) => r.kind === kind && r.key === key);
        if (i >= 0) this.fairUse.splice(i, 1);
        return i >= 0;
      }),
    usedSince: (_, kind, since) =>
      this.read(() => this.fairUse.filter((r) => r.kind === kind && r.at >= since).length),
  });
}

/** The Rust's `billed`: the real gate, hosted, over `plans`. */
const billed = (run: Run, plans: MemoryPlans) => {
  const layer = QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
    Layer.provide(Layer.succeed(Plans, plans.service)),
    Layer.provide(
      Layer.succeed(ProviderVerdict, ProviderVerdict.of({ notRun: () => Effect.succeed(false) })),
    ),
  );
  const gate = Effect.runSync(
    Effect.scoped(Effect.map(Layer.build(layer), Context.get(QueueBilling))),
  );
  run.billing = forQueue(gate, { installationId: 1, account: "o" });
};

/**
 * The Rust's `Builders` over its test store's `builders`: a PR the App opened is, for seats and
 * history, the PR of whoever holds its build. The seam has one `summary` for a labeled PR and one
 * a lane kept, where the Rust has `summary` and `saved`: a PR seen opened by the App is kept as
 * such, so a kept summary, already its builder's, follows the build too.
 */
class Builds {
  holders = new Map<number, string>();
  appOpened = new Set<number>();
  /** The Rust's `run.built`. */
  built(n: number, login: string) {
    this.holders.set(n, login);
  }
  readonly service = Builders.of({
    summary: (n, summary) =>
      Effect.sync(() => {
        if (Option.isSome(summary.author) && summary.author.value.bot) this.appOpened.add(n);
        const login = this.holders.get(n);
        return login !== undefined && this.appOpened.has(n)
          ? {
              ...summary,
              author: Option.some({
                login,
                avatarUrl: `https://github.com/${login}.png`,
                bot: false,
              }),
            }
          : summary;
      }),
  });
}

const openedBy = (login: string, typename: string) => ({
  ...PullRequest.emptyPrDetails,
  author: Option.some({ login, avatarUrl: "", typename }),
});
const by = (login: string) => openedBy(login, "User");
/** Opened by the App, as the build lane opens a PR. */
const byTheApp = () => openedBy("mp[bot]", "Bot");

const setDetails = (s: State, n: number, details: ReturnType<typeof openedBy>) => {
  (s.pr(n) as { details: unknown }).details = details;
};

/** The login each exit of `number` was recorded under. */
const exitAuthors = (number: number) =>
  Effect.gen(function* () {
    const store = yield* RepoStore;
    const now = yield* Clock.currentTimeMillis;
    const exits = yield* store.exits(
      {
        outcomes: [],
        days: Option.none(),
        before: Option.none(),
        limit: 1_000_000,
        pr: Option.none(),
        author: Option.none(),
      },
      now,
    );
    return [...exits]
      .reverse()
      .filter((e) => e.pr === number)
      .map((e) => Option.getOrUndefined(Option.map(e.summary.author, (a) => a.login)));
  });

const withBuilds = (run: Run, builds: Builds) => {
  run.builders = builds.service;
  return run;
};

describe("loop_tests: billing, against the real gate", () => {
  {
    const plans = new MemoryPlans();
    test(
      "aPrivateRepoWaitsOnHoldUntilSubscribed",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            s.addPr(1);
            setDetails(s, 1, by("ada"));
          }),
        );
        billed(run, plans);
        return run;
      },
      (run) =>
        Effect.gen(function* () {
          expect(yield* run.tick()).toBe("idle");
          expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);
          const comment = run.lastComment();
          expect(comment).toContain("Start a free trial of 14 days");
          expect(comment).toContain("https://mergeloop.test/o/settings");
          // Its author takes a seat already, so the subscription starts with it.
          expect(plans.seats).toEqual(["ada"]);

          plans.subscribe();
          yield* run.drain();
          expect(run.merged()).toEqual([1]);
          expect(plans.seats).toEqual(["ada"]);
          expect(plans.fairUse).toEqual([]);
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    test(
      "aPublicRepoOverItsFairUseWaitsForTheHour",
      () => {
        const run = Run.new(new Fake((s) => s.addPr(1)));
        billed(run, plans);
        return run;
      },
      (run) =>
        Effect.gen(function* () {
          const old = (yield* Clock.currentTimeMillis) - 30 * 60 * 1000;
          for (let i = 0; i < FAIR_USE_PRS; i++)
            plans.fairUse.push({ kind: "pr", at: old, key: `old${i}` });

          expect(yield* run.tick()).toBe("idle");
          expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);
          expect(run.lastComment()).toContain("fair-use limit");

          // The hour passes.
          plans.fairUse = plans.fairUse.filter((r) => r.at !== old);
          yield* run.drain();
          expect(run.merged()).toEqual([1]);
          // It counted when it joined, and took no seat. The lane's own job, which the Rust's loop
          // ran only for a conflict or a failed check, counts as each job the run started, once.
          expect(plans.fairUse.map((r) => r.kind)).toEqual([
            "pr",
            ...run.rebase.started.map(() => "job"),
          ]);
          expect(plans.seats).toEqual([]);
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    const builds = new Builds();
    test(
      "aBuiltPrIsItsDevelopersForSeatsAndHistory",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            for (const n of [1, 2]) {
              s.addPr(n);
              setDetails(s, n, byTheApp());
            }
          }),
        );
        billed(run, plans);
        builds.built(1, "bob");
        return withBuilds(run, builds);
      },
      (run) =>
        Effect.gen(function* () {
          expect(yield* run.tick()).toBe("idle");
          // The PR the lane built takes its developer's seat; a PR another App opened takes none.
          expect(plans.seats).toEqual(["bob"]);

          plans.subscribe();
          yield* run.drain();
          expect(run.merged()).toEqual([1, 2]);
          expect(yield* exitAuthors(1)).toEqual(["bob"]);
          expect(yield* exitAuthors(2)).toEqual(["mp[bot]"]);
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    const builds = new Builds();
    test(
      "aDeveloperWithABuiltPrAndTheirOwnTakesOneSeat",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            s.addPr(1);
            setDetails(s, 1, byTheApp());
            s.addPr(2);
            setDetails(s, 2, by("ada"));
          }),
        );
        billed(run, plans);
        builds.built(1, "ada");
        return withBuilds(run, builds);
      },
      (run) =>
        Effect.gen(function* () {
          yield* run.tick();
          expect(plans.seats).toEqual(["ada"]);
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    const builds = new Builds();
    test(
      "aPrAPersonOpenedStaysTheirsWhateverABuildRecords",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            s.addPr(1);
            setDetails(s, 1, by("ada"));
          }),
        );
        billed(run, plans);
        builds.built(1, "bob");
        return withBuilds(run, builds);
      },
      (run) =>
        Effect.gen(function* () {
          yield* run.tick();
          expect(plans.seats).toEqual(["ada"]);
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    const builds = new Builds();
    test(
      "aBuildTakenOverCountsForWhoeverHoldsItWhenTheCountIsMade",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            s.addPr(1);
            setDetails(s, 1, byTheApp());
          }),
        );
        billed(run, plans);
        builds.built(1, "bob");
        return withBuilds(run, builds);
      },
      (run) =>
        Effect.gen(function* () {
          yield* run.tick();
          expect(plans.seats).toEqual(["bob"]);

          // Carol takes the stale claim over before the PR merges: its exit is hers, and the seat
          // it took when it joined stays Bob's, with none added for her.
          builds.built(1, "carol");
          plans.subscribe();
          yield* run.drain();
          expect(run.merged()).toEqual([1]);
          expect(yield* exitAuthors(1)).toEqual(["carol"]);
          expect(plans.seats).toEqual(["bob"]);
        }),
    );
  }

  {
    const builds = new Builds();
    test(
      "aBuildTakenOverIsItsNewHoldersWhenItsPrLeavesUnmerged",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.addPr(1);
            setDetails(s, 1, byTheApp());
            (s.pr(1) as { reviewDecision: unknown }).reviewDecision =
              Option.some("REVIEW_REQUIRED");
          }),
        );
        builds.built(1, "bob");
        return withBuilds(run, builds);
      },
      (run) =>
        Effect.gen(function* () {
          yield* run.tick();
          expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);

          // Carol takes the build over, and the label comes off before the queue looks again: the
          // PR is no longer among the labeled ones, and its exit is still hers.
          builds.built(1, "carol");
          run.gh.state.pr(1).labels = [];
          yield* run.tick();
          expect((yield* run.kinds(1)).at(-1)).toBe("dequeued");
          expect(yield* exitAuthors(1)).toEqual(["carol"]);
        }),
    );
  }
});

/** What an exit was: its typed failure's tag, "defect", or "ok". */
const how = (e: Exit.Exit<unknown, unknown>) =>
  Exit.isSuccess(e)
    ? "ok"
    : Option.match(Cause.findErrorOption(e.cause), {
        onNone: () => (Cause.hasDies(e.cause) ? "defect" : "interrupt"),
        onSome: (x) => (x as { _tag?: string })._tag ?? "untagged",
      });

describe("the plan's store unreachable, through the loop", () => {
  {
    const plans = new MemoryPlans();
    test(
      "aPlanThatCannotBeReadFailsTheTickHoldsNothingAndTellsTheTruthAfter",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            s.addPr(1);
            setDetails(s, 1, by("ada"));
          }),
        );
        billed(run, plans);
        return run;
      },
      (run) =>
        Effect.gen(function* () {
          plans.readsDown = true;
          const exit = yield* Effect.exit(run.tick());
          expect(how(exit)).not.toBe("defect");
          expect(run.merged()).toEqual([]);
          expect(run.commentsOn(1)).toEqual([]);
          expect(yield* run.kinds(1)).not.toContain("held");

          // It reads again: the hold, its reason, and its comment are the true ones.
          plans.readsDown = false;
          yield* run.tick();
          expect(yield* run.kinds(1)).toEqual(["enqueued", "held"]);
          expect(run.lastComment()).toContain("Start a free trial of 14 days");
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    plans.subscribe();
    test(
      "aPayingWorkspaceIsNeverHeldWhenItsPlanCannotBeRead",
      () => {
        const run = Run.new(
          new Fake((s) => {
            s.private = true;
            s.addPr(1);
            setDetails(s, 1, by("ada"));
          }),
        );
        billed(run, plans);
        return run;
      },
      (run) =>
        Effect.gen(function* () {
          plans.readsDown = true;
          expect(how(yield* Effect.exit(run.tick()))).not.toBe("defect");
          plans.readsDown = false;
          yield* run.drain();
          expect(run.merged()).toEqual([1]);
          expect(yield* run.kinds(1)).not.toContain("held");
        }),
    );
  }

  {
    const plans = new MemoryPlans();
    test(
      "aCountThatCannotBeMadeFailsItsTrunkNotTheTickAndCountsOnceAfter",
      () => {
        const run = Run.new(new Fake((s) => s.addPr(1)));
        billed(run, plans);
        return run;
      },
      (run) =>
        Effect.gen(function* () {
          // Ten minutes of alarms with the store's writes down: the count and the job's start wait,
          // retried, and nothing merges unbilled.
          plans.writesDown = true;
          const from = yield* Clock.currentTimeMillis;
          yield* Effect.flatMap(Queue, (q) => q.wake);
          yield* run.alarms(
            Effect.map(Clock.currentTimeMillis, (t) => t >= from + 10 * 60 * 1000),
            5_000,
          );
          expect(run.merged()).toEqual([]);
          expect(plans.fairUse).toEqual([]);

          // Back: the enqueue counted once, each job once, in whichever order their retries came,
          // and it merges.
          plans.writesDown = false;
          yield* run.drain();
          expect(run.merged()).toEqual([1]);
          expect(plans.fairUse.map((r) => r.kind).sort()).toEqual(
            ["pr", ...run.rebase.started.map(() => "job")].sort(),
          );
        }),
    );
  }
});
