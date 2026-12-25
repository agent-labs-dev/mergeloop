// The queue loop's seam over the gate (`forQueue`), over the workspace's real store (in-memory
// SQLite) or plans in memory: what it asks of which workspace; an enqueue counted once however
// often it is told, its reply lost or not; every failure of the store an answer of exactly one
// kind; and a job's start and end, in any order, told twice or never ended. Each property is
// generated, from a fixed seed, against an oracle written from its rule.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { describe, expect, it } from "@effect/vitest";
import { StoreError } from "@mergeloop/store/errors";
import { Batch, Billing, migrate, primaryServices } from "@mergeloop/workspace";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import {
  BillingUnavailable,
  enqueueKey,
  FAIR_USE_JOBS,
  FAIR_USE_PRS,
  forQueue,
  Plans,
  type PlansShape,
  ProviderVerdict,
  plansFromWorkspace,
  QueueBilling,
  type QueueBillingShape,
  type QueuedKey,
} from "../src/index.ts";

const REPO = { installationId: 7, account: "o" };
const KEY: QueuedKey = { repo: "o/r", pr: 1, enqueue: "enqueue 1" };

/** A seeded generator: the same cases every run. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};
const pick = <A>(r: () => number, xs: ReadonlyArray<A>): A => xs[Math.floor(r() * xs.length)] as A;

/** The workspace's store, migrated, in memory. */
const Db = primaryServices.pipe(
  Layer.provideMerge(
    Layer.effectDiscard(migrate).pipe(
      Layer.provideMerge(
        Batch.sqlite.pipe(Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" }))),
      ),
    ),
  ),
);

/** A gate that records each call, or fails each with `BillingUnavailable`. */
const recording = (down = false) => {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const call =
    <A>(name: string, value: A) =>
    (...a: ReadonlyArray<unknown>) =>
      Effect.suspend(() => {
        calls.push([name, ...a]);
        return down
          ? Effect.fail(new BillingUnavailable({ reason: "down", cause: undefined }))
          : Effect.succeed(value);
      });
  const b: QueueBillingShape = {
    gate: call("gate", Option.none()),
    queued: call("queued", undefined),
    jobStarted: call("jobStarted", undefined),
    jobEnded: call("jobEnded", undefined),
    jobRefused: call("jobRefused", undefined),
  };
  return { calls, b };
};

describe("forQueue", () => {
  it.effect("asks the repo's workspace, each step with the loop's own key", () =>
    Effect.gen(function* () {
      const { calls, b } = recording();
      const loop = forQueue(b, REPO);
      yield* loop.gate(true);
      yield* loop.queued(false, ["ada"], KEY);
      yield* loop.jobStarted(false, "node/main/1/2/0");
      yield* loop.jobEnded(true, "node/main/1/2/0");
      yield* loop.jobRefused(false, "node/main/1/2/0");
      expect(calls).toEqual([
        ["gate", 7, "o", true],
        ["queued", 7, false, ["ada"], enqueueKey(KEY)],
        ["jobStarted", 7, false, "node/main/1/2/0"],
        ["jobEnded", 7, true, "node/main/1/2/0"],
        ["jobRefused", 7, false, "node/main/1/2/0"],
      ]);
    }),
  );

  it("names two enqueues alike exactly when every part of them is alike", () => {
    const r = random(11);
    const parts = {
      repo: ["o/r", "o/r2", 'o/"r', "o/r,1"],
      pr: [1, 2, 11],
      enqueue: ["enqueue 1", "enqueue 4", "enqueue 41", "enqueue 4,"],
    };
    for (let i = 0; i < 2_000; i++) {
      const a: QueuedKey = {
        repo: pick(r, parts.repo),
        pr: pick(r, parts.pr),
        enqueue: pick(r, parts.enqueue),
      };
      const b: QueuedKey = {
        repo: pick(r, parts.repo),
        pr: pick(r, parts.pr),
        enqueue: pick(r, parts.enqueue),
      };
      const same = a.repo === b.repo && a.pr === b.pr && a.enqueue === b.enqueue;
      expect([a, b, enqueueKey(a) === enqueueKey(b)]).toEqual([a, b, same]);
    }
  });
});

describe("an enqueue is counted once, however often it is told (generated)", () => {
  /**
   * The gate over the real store, its counts' replies lost as `lose` says: the count is made, and
   * the caller is told it failed, so the loop's outbox tells it again, until one is taken.
   */
  const lossy = (lose: () => boolean) =>
    Effect.gen(function* () {
      const store = yield* Billing;
      const real = yield* Effect.provide(
        Plans,
        plansFromWorkspace.pipe(Layer.provide(Layer.succeed(Billing, store))),
      );
      const lost = <A>(e: Effect.Effect<A, StoreError>) =>
        Effect.flatMap(e, (a) =>
          lose()
            ? Effect.fail(new StoreError({ message: "the reply was lost" }))
            : Effect.succeed(a),
        );
      const plans: PlansShape = {
        ...real,
        countOnce: (...a) => lost(real.countOnce(...a)),
        addSeat: (...a) => lost(real.addSeat(...a)),
      };
      return yield* Effect.provide(
        QueueBilling,
        QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
          Layer.provide(Layer.succeed(Plans, plans)),
          Layer.provide(ProviderVerdict.unrecorded),
        ),
      );
    });

  for (let seed = 1; seed <= 40; seed++)
    it.effect(`seed ${seed}`, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const r = random(seed);
        const gate = yield* lossy(() => r() < 0.3);
        const loop = forQueue(gate, REPO);
        // Enqueues of a few PRs: a re-queue (another enqueue), another PR, another repo.
        const enqueues: Array<QueuedKey> = [];
        for (let i = 0; i < 6; i++)
          enqueues.push({
            repo: pick(r, ["o/r", "o/s"]),
            pr: pick(r, [1, 2]),
            enqueue: pick(r, ["enqueue 1", "enqueue 2", "enqueue 3", "enqueue 12"]),
          });
        const isPrivate = r() < 0.5;
        // Each told one to four times, in any order; each telling retried until it is taken.
        const tellings = enqueues.flatMap((k) =>
          Array.from({ length: 1 + Math.floor(r() * 4) }, () => k),
        );
        tellings.sort(() => r() - 0.5);
        const authorsOf = (k: QueuedKey) => [`dev${k.pr}`, "Ada"];
        for (const k of tellings)
          for (let tries = 0; ; tries++) {
            const told = yield* Effect.exit(loop.queued(isPrivate, authorsOf(k), k));
            if (Exit.isSuccess(told)) break;
            if (tries >= 50) expect(Cause.pretty(told.cause)).toBe("");
          }
        const store = yield* Billing;
        const distinct = new Set(enqueues.map(enqueueKey)).size;
        const seats = yield* store.seatCount(7);
        if (isPrivate) {
          // A private repo's enqueue takes its authors' seats, once each: no count.
          expect(yield* store.fairUseSince(7, "pr", 0)).toBe(0);
          expect(seats).toBe(new Set(enqueues.flatMap(authorsOf).map((l) => l.toLowerCase())).size);
        } else {
          expect(yield* store.fairUseSince(7, "pr", 0)).toBe(distinct);
          expect(seats).toBe(0);
        }
      }).pipe(Effect.provide(Db)),
    );
});

/** What the gate answered: allowed, held for a reason, or unavailable with its reason. */
type Answered =
  | { readonly kind: "allowed" }
  | { readonly kind: "held"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "defect" };
const answered = (
  e: Exit.Exit<Option.Option<{ reason: { kind: string } }>, BillingUnavailable>,
): Answered => {
  if (Exit.isSuccess(e))
    return Option.match(e.value, {
      onNone: () => ({ kind: "allowed" }),
      onSome: (h) => ({ kind: "held", reason: h.reason.kind }),
    });
  const failed = Cause.findErrorOption(e.cause);
  if (Option.isSome(failed) && failed.value instanceof BillingUnavailable)
    return { kind: "unavailable", reason: failed.value.message };
  return { kind: "defect" };
};

describe("every failure of the store is exactly one answer (generated)", () => {
  /** The Rust's statuses (`Access::of`): none, a trial, live, retried, and every other. */
  const STATUSES = [
    undefined,
    "trialing",
    "active",
    "past_due",
    "canceled",
    "unpaid",
    "incomplete",
    "paused",
  ];
  const READS = ["none", "subscription", "pr counts", "job counts"] as const;

  it.effect("the gate: allowed, held for the plan's reason, or unavailable with a reason", () =>
    Effect.gen(function* () {
      let cases = 0;
      for (const status of STATUSES)
        for (const isPrivate of [true, false])
          for (const down of READS)
            for (const used of [0, FAIR_USE_PRS - 1, FAIR_USE_PRS])
              for (const jobs of [0, FAIR_USE_JOBS]) {
                const fail = (what: (typeof READS)[number]) =>
                  down === what
                    ? Effect.fail(new StoreError({ message: `${what} down` }))
                    : undefined;
                const plans = Plans.of({
                  subscription: () =>
                    fail("subscription") ??
                    Effect.succeed(
                      status === undefined
                        ? Option.none()
                        : Option.some({ status, trialEnd: Option.none() }),
                    ),
                  usedSince: (_, kind) =>
                    (kind === "pr" ? fail("pr counts") : fail("job counts")) ??
                    Effect.succeed(kind === "pr" ? used : jobs),
                  addSeat: () => Effect.succeed(false),
                  countOnce: () => Effect.succeed(false),
                  uncount: () => Effect.succeed(false),
                });
                const gate = yield* Effect.provide(
                  QueueBilling,
                  QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
                    Layer.provide(Layer.succeed(Plans, plans)),
                    Layer.provide(ProviderVerdict.unrecorded),
                  ),
                );
                const got = answered(yield* Effect.exit(forQueue(gate, REPO).gate(isPrivate)));
                // The oracle, from the Rust's `gate`: a private repo reads the plan alone, a public
                // one the hour's counts alone; what it reads and cannot is unavailable.
                const reads = isPrivate ? ["subscription"] : ["pr counts", "job counts"];
                const expected: Answered = reads.includes(down)
                  ? {
                      kind: "unavailable",
                      reason: `the workspace's plan could not be read: ${down} down`,
                    }
                  : isPrivate
                    ? ["trialing", "active", "past_due"].includes(status ?? "")
                      ? { kind: "allowed" }
                      : { kind: "held", reason: "no_subscription" }
                    : used >= FAIR_USE_PRS || jobs >= FAIR_USE_JOBS
                      ? { kind: "held", reason: "fair_use_limit" }
                      : { kind: "allowed" };
                expect([status, isPrivate, down, used, jobs, got]).toEqual([
                  status,
                  isPrivate,
                  down,
                  used,
                  jobs,
                  expected,
                ]);
                cases++;
              }
      expect(cases).toBe(STATUSES.length * 2 * READS.length * 3 * 2);
    }),
  );

  it.effect("each count: done, or unavailable with what could not be done, never a defect", () =>
    Effect.gen(function* () {
      const WRITES = ["none", "addSeat", "countOnce", "uncount", "notRun"] as const;
      for (const down of WRITES)
        for (const isPrivate of [true, false]) {
          const fail = <A>(what: (typeof WRITES)[number], a: A) =>
            down === what
              ? Effect.fail(new StoreError({ message: `${what} down` }))
              : Effect.succeed(a);
          const plans = Plans.of({
            subscription: () => Effect.succeed(Option.none()),
            usedSince: () => Effect.succeed(0),
            addSeat: () => fail("addSeat", true),
            countOnce: () => fail("countOnce", true),
            uncount: () => fail("uncount", true),
          });
          const gate = yield* Effect.provide(
            QueueBilling,
            QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
              Layer.provide(Layer.succeed(Plans, plans)),
              Layer.provide(
                Layer.succeed(
                  ProviderVerdict,
                  ProviderVerdict.of({ notRun: (_, job) => fail("notRun", job === "refused") }),
                ),
              ),
            ),
          );
          const loop = forQueue(gate, REPO);
          const outcome = (e: Exit.Exit<void, BillingUnavailable>) =>
            Exit.isSuccess(e)
              ? "done"
              : Option.match(Cause.findErrorOption(e.cause), {
                  onNone: () => "defect",
                  onSome: (x) =>
                    x instanceof BillingUnavailable ? `unavailable: ${x.message}` : "defect",
                });
          const got = [
            outcome(yield* Effect.exit(loop.queued(isPrivate, ["ada"], KEY))),
            // A job that ran starts; one the provider would not run ends.
            outcome(yield* Effect.exit(loop.jobStarted(isPrivate, "ran"))),
            outcome(yield* Effect.exit(loop.jobEnded(isPrivate, "refused"))),
            // A run its runner refused to start: its count taken back, unverified.
            outcome(yield* Effect.exit(loop.jobRefused(isPrivate, "refused"))),
          ];
          // What each reads and writes: a private repo's enqueue its seats, a public one's its
          // count; a job on a public repo its verdict and count, on a private one nothing.
          const expected = [
            (isPrivate ? down === "addSeat" : down === "countOnce")
              ? `unavailable: the PR's place in the plan could not be recorded: ${down} down`
              : "done",
            !isPrivate && (down === "notRun" || down === "countOnce")
              ? `unavailable: the job's count could not be recorded: ${down} down`
              : "done",
            !isPrivate && (down === "notRun" || down === "uncount")
              ? `unavailable: the job's count could not be taken back: ${down} down`
              : "done",
            !isPrivate && down === "uncount"
              ? `unavailable: the refused run's count could not be taken back: ${down} down`
              : "done",
          ];
          expect([down, isPrivate, got]).toEqual([down, isPrivate, expected]);
        }
    }),
  );
});

describe("a job's start and end, in any order, told twice, or never ended (generated)", () => {
  type Told = { readonly kind: "start" | "end"; readonly job: string };
  for (let seed = 1; seed <= 60; seed++)
    it.effect(`seed ${seed}`, () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000);
        const r = random(seed * 7);
        const jobs = ["a/main/1/1/0", "a/main/1/1/1", "a/main/2/1/0"];
        // Whether the provider would not run each job: known to the proxy's record once it ended.
        const refused = new Map(jobs.map((j) => [j, r() < 0.5]));
        const ended = new Set<string>();
        const isPrivate = r() < 0.3;
        const tellings: Array<Told> = [];
        for (const job of jobs) {
          const starts = Math.floor(r() * 3);
          const ends = Math.floor(r() * 3);
          for (let i = 0; i < starts; i++) tellings.push({ kind: "start", job });
          for (let i = 0; i < ends; i++) tellings.push({ kind: "end", job });
        }
        tellings.sort(() => r() - 0.5);
        const store = yield* Billing;
        const plans = yield* Effect.provide(
          Plans,
          plansFromWorkspace.pipe(Layer.provide(Layer.succeed(Billing, store))),
        );
        const gate = yield* Effect.provide(
          QueueBilling,
          QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
            Layer.provide(Layer.succeed(Plans, plans)),
            Layer.provide(
              Layer.succeed(
                ProviderVerdict,
                ProviderVerdict.of({
                  notRun: (_, job) => Effect.succeed(ended.has(job) && refused.get(job) === true),
                }),
              ),
            ),
          ),
        );
        const loop = forQueue(gate, REPO);
        for (const t of tellings) {
          if (t.kind === "end") ended.add(t.job);
          yield* t.kind === "start"
            ? loop.jobStarted(isPrivate, t.job)
            : loop.jobEnded(isPrivate, t.job);
        }
        // A job counts, once, if it was started, unless the provider would not run it; a private
        // repo's jobs never count (its seats pay for them), as the Rust's `job`.
        const counts = jobs.filter(
          (j) =>
            !isPrivate &&
            tellings.some((t) => t.kind === "start" && t.job === j) &&
            !(refused.get(j) === true && ended.has(j)),
        ).length;
        expect([tellings, yield* store.fairUseSince(7, "job", 0)]).toEqual([tellings, counts]);
      }).pipe(Effect.provide(Db)),
    );

  // Each way a job goes as the loop tells it (a start just before the sandbox starts; an end only
  // when its result says the agent was unavailable), against the Rust's `job` and `job_not_run`
  // (`crates/billing/src/lib.rs` 171-191): a public repo's job counts from its start, and not once
  // the provider would not run it; a private repo's never.
  const PATHS: ReadonlyArray<readonly [string, ReadonlyArray<"start" | "end">, boolean, number]> = [
    ["runs to a result", ["start"], false, 1],
    ["the agent unavailable", ["start", "end"], true, 0],
    ["a start told twice after a replay", ["start", "start"], false, 1],
    ["an end told twice", ["start", "end", "end"], true, 0],
    ["an end for a start billing never saw", ["end"], true, 0],
    ["a start told again after a cut and its end", ["start", "end", "start"], true, 0],
  ];
  for (const [name, told, unavailable, rust] of PATHS)
    for (const isPrivate of [false, true])
      it.effect(`${isPrivate ? "private" : "public"}: ${name}: counts as the Rust does`, () =>
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000);
          const store = yield* Billing;
          const plans = yield* Effect.provide(
            Plans,
            plansFromWorkspace.pipe(Layer.provide(Layer.succeed(Billing, store))),
          );
          let ended = false;
          const gate = yield* Effect.provide(
            QueueBilling,
            QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
              Layer.provide(Layer.succeed(Plans, plans)),
              // The proxy's record agrees with the result: the provider would not run it.
              Layer.provide(
                Layer.succeed(
                  ProviderVerdict,
                  ProviderVerdict.of({ notRun: () => Effect.succeed(ended && unavailable) }),
                ),
              ),
            ),
          );
          const loop = forQueue(gate, REPO);
          for (const t of told) {
            if (t === "end") ended = true;
            yield* t === "start"
              ? loop.jobStarted(isPrivate, "a/main/1/1/0")
              : loop.jobEnded(isPrivate, "a/main/1/1/0");
          }
          expect(yield* store.fairUseSince(7, "job", 0)).toBe(isPrivate ? 0 : rust);
        }).pipe(Effect.provide(Db)),
      );

  it.effect("differs from the Rust on purpose: a start told twice counts once", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const store = yield* Billing;
      const plans = yield* Effect.provide(
        Plans,
        plansFromWorkspace.pipe(Layer.provide(Layer.succeed(Billing, store))),
      );
      const gate = yield* Effect.provide(
        QueueBilling,
        QueueBilling.layer({ publicUrl: "https://mergeloop.test" }).pipe(
          Layer.provide(Layer.succeed(Plans, plans)),
          Layer.provide(ProviderVerdict.unrecorded),
        ),
      );
      const loop = forQueue(gate, REPO);
      yield* loop.jobStarted(false, "a/main/1/1/0");
      yield* loop.jobStarted(false, "a/main/1/1/0");
      expect(yield* store.fairUseSince(7, "job", 0)).toBe(1);
    }).pipe(Effect.provide(Db)),
  );
});
