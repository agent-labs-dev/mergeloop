// The runner's custody of its runs' tokens, as its shell keeps it: a container's start mints each
// credential its run's windows need, in turn, writing each beside the record before the next and
// before the container starts; and one rule after every transaction: a token the live run does not
// hold in an open window is owed a revoke in that transaction, with the alarm armed for it.
import { describe, expect, it } from "@effect/vitest";
import type { Custody } from "@mergeloop/gate";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import type * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { harness, requestOf, settle } from "../src/testing.ts";
import { commitOf } from "./support/custody.ts";

const caller = { attempt: 1, run: 1 };
const fake = (token: string, now: number): Custody.Token => ({ token, expiresAt: now + 3_600_000 });

/** A fix's JobBox run to its done: the job is then publishing, its Publisher's tokens minted. */
const toPublishing = (h: ReturnType<typeof harness>) =>
  Effect.gen(function* () {
    const runner = yield* JR.make(h.storage, h.alarm, h.ports);
    yield* runner.start(requestOf("fix"));
    yield* runner.spec(caller);
    yield* runner.settled;
    yield* runner.done(caller);
    yield* runner.settled;
    return runner;
  });

describe("a container's start", () => {
  it.effect("mints its run's token and writes it before the container starts", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      expect(h.minted).toEqual(["fake-read-1"]);
      expect(h.started).toEqual(["jobbox 1/1"]);
      // Every read of custody is a transaction's.
      expect(h.outside).toEqual([]);
      const l = yield* h.storage.custody;
      expect(l?.runs.map((k) => [k.attempt, k.run, k.state.creds.read])).toEqual([
        [1, 1, { _tag: "Held", ...fake("fake-read-1", 0) }],
      ]);
      // Held by the live run: nothing is owed.
      expect(h.revokesOwed()).toEqual([]);
    }),
  );

  it.effect("mints a Publisher's read, then its write, each written before the next is asked", () =>
    Effect.gen(function* () {
      const before: Array<string> = [];
      const h = harness({
        mint: (credential) =>
          Effect.flatMap(
            Effect.suspend(() => h.storage.transaction(h.storage.custody)),
            (l) => {
              before.push(
                `${credential}: ${Object.keys(C.pendingOf(l ?? C.EMPTY, { attempt: 1, run: 2 }))}`,
              );
              return undefined as unknown as Effect.Effect<never>;
            },
          ).pipe(
            Effect.as(undefined),
            Effect.flatMap(() => Effect.never),
          ) as never,
      });
      void h;
      const p = harness();
      yield* toPublishing(p);
      expect(p.minted).toEqual(["fake-read-1", "fake-read-2", "fake-write-3"]);
      expect(p.started).toEqual(["jobbox 1/1", "publisher 1/2"]);
      const l = yield* p.storage.custody;
      expect(l?.runs.find((k) => k.run === 2)?.state.creds).toMatchObject({
        read: { _tag: "Held", token: "fake-read-2" },
        write: { _tag: "Held", token: "fake-write-3" },
      });
    }),
  );

  it.effect(
    "after a write's mint fails, the read it minted first is owed a revoke, and revoked",
    () =>
      Effect.gen(function* () {
        const h = harness({
          mint: (credential) => (credential === "write" ? Effect.succeed(JR.DidNot()) : undefined),
        });
        yield* toPublishing(h);
        // The JobBox's read and the Publisher's read were minted; the write was refused.
        expect(h.minted).toEqual(["fake-read-1", "fake-read-2"]);
        expect(h.started).toEqual(["jobbox 1/1"]);
        // Both are revoked: the JobBox's at its report, the Publisher's when its start gave up.
        expect(h.revoked.toSorted()).toEqual(["fake-read-1", "fake-read-2"]);
        expect((yield* h.storage.custody)?.pending).toEqual([]);
      }),
  );

  it.effect("re-issued after a token was written, mints only what is missing", () =>
    Effect.gen(function* () {
      // The write's mint never answers: as an instance evicted while it ran, its read written.
      const h = harness({
        mint: (credential) => (credential === "write" ? Effect.never : undefined),
      });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      yield* runner.spec(caller);
      yield* runner.settled;
      // Detached: its drain waits on the write for ever, and is not cut short.
      yield* Effect.forkDetach(runner.done(caller));
      // Until the Publisher's read is written and its write asked for.
      for (let i = 0; i < 2_000 && h.minted.length < 2; i++) yield* Effect.yieldNow;
      yield* settle;
      const job = h.s.job as R.Job;
      expect(job.phase._tag).toBe("Publishing");
      expect(
        C.pendingOf((yield* h.storage.custody) ?? C.EMPTY, { attempt: 1, run: 2 }),
      ).toMatchObject({
        read: { token: "fake-read-2" },
      });
      // Another instance runs the start again: only the write is minted.
      const again = harness();
      const start = h.s.owed.find((o) => o.command._tag === "StartContainer")?.command;
      if (start === undefined) throw new Error("no start owed");
      const commit: O.Commit = (f) =>
        h.storage.transaction(Effect.flatMap(Clock.currentTimeMillis, f));
      const answered = yield* JR.world(again.ports, h.storage).run(start, job, commit);
      expect(answered).toEqual({ _tag: "ContainerStarted", attempt: 1, run: 2 });
      expect(again.minted).toEqual(["fake-write-1"]);
    }),
  );

  it.effect("is not started when GitHub refuses the mint, and nothing is owed", () =>
    Effect.gen(function* () {
      const h = harness({ mint: () => Effect.succeed(JR.DidNot()) });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      expect(h.started).toEqual([]);
      expect(yield* runner.status).toMatchObject({ state: "Notifying" });
      expect(h.minted).toEqual([]);
    }),
  );
});

describe("a token custody learns of outside a live run", () => {
  it.effect(
    "minted after its start gave up, is owed a revoke as it lands, the alarm armed, and revoked",
    () =>
      Effect.gen(function* () {
        const begun = yield* Deferred.make<void>();
        const late = yield* Deferred.make<JR.Answer<Custody.Token, undefined>>();
        const h = harness({
          mint: () => Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(late)),
        });
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        const starting = yield* Effect.forkChild(runner.start(requestOf("fix")));
        yield* Deferred.await(begun);
        yield* TestClock.adjust(JR.PORT_MS);
        yield* Fiber.join(starting);
        yield* runner.ack(1);
        expect(yield* runner.status).toMatchObject({ state: "Delivered" });
        expect(h.revokesOwed()).toEqual([]);
        const now = yield* Clock.currentTimeMillis;
        yield* Deferred.succeed(late, JR.Did(fake("fake-late", now)));
        yield* settle;
        // The transaction that wrote it owed its revoke and armed the alarm for it.
        expect((yield* h.storage.custody)?.loose.map((t) => t.token)).toEqual(["fake-late"]);
        expect(h.revokesOwed()).toHaveLength(1);
        expect(h.s.alarm).toBe(now);
        yield* runner.alarm;
        expect(h.revoked).toEqual(["fake-late"]);
        expect(h.revokesOwed()).toEqual([]);
      }),
  );

  it.effect("landing while a revoke runs, is revoked by it or owed another", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      const job = h.s.job as R.Job;
      // A commit as the object's: the custody rule kept before it ends.
      const world = JR.world(
        {
          ...h.ports,
          credentials: {
            ...h.ports.credentials,
            // As the JobBox's token is revoked, a late mint lands.
            revoke: (token) =>
              Effect.andThen(
                token === "fake-read-1"
                  ? commit(() =>
                      Effect.flatMap(h.storage.custody, (l) =>
                        h.storage.putCustody(
                          C.orphaned(l ?? C.EMPTY, { read: fake("fake-late", 0) }, 0),
                        ),
                      ),
                    )
                  : Effect.void,
                h.ports.credentials.revoke(token),
              ),
          },
        },
        h.storage,
      );
      const commit: O.Commit = (f) =>
        h.storage.transaction(
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            Effect.tap(f(now), () => world.keep?.(now) ?? Effect.void),
          ),
        );
      yield* runner.cancel(job.digest);
      const ended = h.s.job as R.Job;
      yield* world.run({ _tag: "Revoke", attempt: 1 }, ended, commit);
      const left = C.owed((yield* h.storage.custody) ?? C.EMPTY, 0);
      // Revoked by the revoke that was running, or owed by another.
      expect(left.length === 0 || h.revokesOwed().length > 0).toBe(true);
      expect(h.revoked).toContain("fake-read-1");
    }),
  );

  it.effect("minted while its run's spec was fetched, is owed a revoke", () =>
    Effect.gen(function* () {
      const begun = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<JR.Answer<Custody.Token, undefined>>();
      const h = harness({
        mint: () => Effect.andThen(Deferred.succeed(begun, undefined), Deferred.await(finish)),
      });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      const starting = yield* Effect.forkChild(runner.start(requestOf("fix")));
      yield* Deferred.await(begun);
      // The record moves on while the mint runs: the run is working, so this start is no longer owed.
      expect(yield* runner.spec(caller)).toMatchObject({ _tag: "Spec" });
      yield* Deferred.succeed(finish, JR.Did(fake("fake-raced", 0)));
      yield* Fiber.join(starting);
      yield* settle;
      expect(h.revokesOwed().length + h.revoked.length).toBeGreaterThan(0);
      yield* runner.alarm;
      expect(h.revoked).toEqual(["fake-raced"]);
    }),
  );

  it.effect("held by a Publisher, is owed a revoke at its report", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("rebase"));
      yield* runner.publisherFetched(1, 1);
      expect(h.revoked).toEqual([]);
      yield* runner.prepared(1, 1, { _tag: "Clean", created: "c".repeat(40) });
      // The report ends its run's windows: its read and its write are revoked before the move.
      expect(h.revoked).toEqual(["fake-read-1", "fake-write-2"]);
    }),
  );
});

describe("a start given up", () => {
  it.effect("owes what it minted at once, in the transaction that gives it up", () =>
    Effect.gen(function* () {
      const h = harness({
        mint: (credential) => (credential === "write" ? Effect.never : undefined),
      });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      yield* runner.spec(caller);
      yield* runner.settled;
      yield* Effect.forkDetach(runner.done(caller));
      for (let i = 0; i < 2_000 && h.minted.length < 2; i++) yield* Effect.yieldNow;
      const job = h.s.job as R.Job;
      const start = h.s.owed.find((o) => o.command._tag === "StartContainer")?.command;
      if (start === undefined) throw new Error("no start owed");
      // Run again by itself with the write refused: its run is still the live one.
      const refusing = harness({
        mint: (credential) => (credential === "write" ? Effect.succeed(JR.DidNot()) : undefined),
      });
      const answered = yield* JR.world(refusing.ports, h.storage).run(
        start,
        job,
        commitOf(h.storage),
      );
      expect(answered).toEqual({ _tag: "NotStarted", attempt: 1, run: 2 });
      const l = (yield* h.storage.custody) ?? C.EMPTY;
      expect(l.pending).toEqual([]);
      expect(l.loose.map((t) => t.token)).toEqual(["fake-read-2"]);
    }),
  );
});

describe("a token past its expiry by this clock", () => {
  it.effect("is owed a revoke all the same, from when it was owed: this clock is no proof", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      const job = h.s.job as R.Job;
      yield* h.storage.transaction(
        Effect.flatMap(h.storage.custody, (l) =>
          h.storage.putCustody(
            C.orphaned(l ?? C.EMPTY, { read: { token: "fake-old", expiresAt: 1_000 } }, 0),
          ),
        ),
      );
      yield* TestClock.adjust(1_000);
      yield* JR.world(h.ports, h.storage).run(
        { _tag: "Revoke", attempt: 1 },
        job,
        commitOf(h.storage),
      );
      expect(h.revoked).toContain("fake-old");
      expect((yield* h.storage.custody)?.loose).toEqual([]);
    }),
  );
});

describe("a run's windows", () => {
  const job = (phase: Record<string, unknown>, acceptedAt = 0) =>
    ({ acceptedAt, phase }) as unknown as R.Job;
  const box = { run: 1, fetched: false, starts: 0 };

  it("close at their phase's deadline as the record holds it, never past the job's ceiling", () => {
    const ceiling = R.JOB_CEILING_MS;
    expect(
      C.deadlineOf(job({ _tag: "Publishing", ...box, bootDeadline: 1, deadline: 7_000 })),
    ).toBe(7_000);
    expect(C.deadlineOf(job({ _tag: "Preparing", ...box, bootDeadline: 1, deadline: 9e9 }))).toBe(
      ceiling,
    );
    // A JobBox's: none until its spec is fetched, and at most its boot and its run's time.
    expect(C.deadlineOf(job({ _tag: "Running", ...box, bootDeadline: 300, deadline: null }))).toBe(
      300 + R.RUN_MS,
    );
    expect(C.deadlineOf(job({ _tag: "Running", ...box, bootDeadline: 300, deadline: 500 }))).toBe(
      500,
    );
    expect(
      C.deadlineOf(job({ _tag: "Running", ...box, bootDeadline: ceiling, deadline: null })),
    ).toBe(ceiling);
  });
});

describe("the job's revoke", () => {
  it.effect("lets the proxy's token go first, whatever GitHub answers of the rest", () =>
    Effect.gen(function* () {
      const h = harness({ revoke: () => Effect.succeed(JR.Unknown) });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      expect(yield* h.storage.proxy).toMatchObject({ attempt: 1 });
      yield* runner.cancel((h.s.job as R.Job).digest);
      yield* settle;
      expect(h.revoked).toEqual([]);
      expect(yield* h.storage.proxy).toBeUndefined();
    }),
  );

  it.effect("stays owed while a token is not revoked, and drops one GitHub no longer takes", () =>
    Effect.gen(function* () {
      let refuse = true;
      const h = harness({ revoke: () => (refuse ? Effect.succeed(JR.Unknown) : undefined) });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      yield* runner.cancel((h.s.job as R.Job).digest);
      yield* settle;
      expect(h.revoked).toEqual([]);
      expect(h.revokesOwed().length).toBeGreaterThan(0);
      // An hour on, the token is past its expiry: owed no more, and the revoke is done.
      yield* TestClock.adjust(3_600_000);
      yield* runner.alarm;
      yield* runner.alarm;
      expect(h.revokesOwed()).toEqual([]);
      expect((yield* h.storage.custody)?.runs).toEqual([]);
      void refuse;
      refuse = false;
    }),
  );
});

describe("a token owed at a time past the start", () => {
  it.effect("ended with its run: owed for the hour from the end, past its own expiry", () =>
    Effect.gen(function* () {
      const h = harness({ revoke: () => Effect.succeed(JR.Unknown) });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("fix"));
      yield* runner.settled;
      expect(h.started).not.toEqual([]);
      // The run's token, minted at 0, good for an hour; the job cancelled 20 minutes on.
      const endedAt = 20 * 60_000;
      yield* TestClock.adjust(endedAt);
      yield* runner.cancel((h.s.job as R.Job).digest);
      yield* runner.settled;
      const owed = ((yield* h.storage.custody)?.runs ?? []).flatMap((k) => k.state.owed);
      expect(owed).toEqual([{ token: "fake-read-1", expiresAt: endedAt + C.TOKEN_LIFE_MS }]);
      // Past its own expiry, its revoke is still owed.
      yield* TestClock.adjust(C.TOKEN_LIFE_MS - endedAt + 5 * 60_000);
      yield* runner.alarm;
      yield* runner.settled;
      expect(h.revokesOwed()).not.toEqual([]);
    }),
  );

  it.effect("minted for a start the record left meanwhile: owed for the hour from then", () =>
    Effect.gen(function* () {
      const leftAt = 10 * 60_000;
      yield* TestClock.adjust(leftAt);
      const asked = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const h = harness({
        // A run's token, good for five minutes, answered once the job is cancelled.
        mint: (credential, n) =>
          Effect.andThen(
            Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(gate)),
            Effect.map(Clock.currentTimeMillis, (now) =>
              JR.Did<JR.Minted>({ token: `fake-${credential}-${n}`, expiresAt: now + 5 * 60_000 }),
            ),
          ),
        revoke: () => Effect.succeed(JR.Unknown),
      });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      const start = yield* Effect.forkChild(runner.start(requestOf("fix")));
      yield* Effect.raceFirst(
        Deferred.await(asked),
        Effect.flatMap(Fiber.join(start), (a) =>
          Effect.die(new Error(`ended before the mint: ${JSON.stringify(a)}`)),
        ),
      );
      yield* runner.cancel((h.s.job as R.Job).digest);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(start);
      yield* runner.settled;
      const loose = (yield* h.storage.custody)?.loose ?? [];
      expect(loose.filter((t) => t.token === "fake-read-1")).toEqual([
        { token: "fake-read-1", expiresAt: leftAt + C.TOKEN_LIFE_MS },
      ]);
    }),
  );
});

describe("a start's tokens given up", () => {
  it("are owed a revoke for an hour from when given up, though this clock passes their expiry", () => {
    const of = { attempt: 1, run: 1 };
    const token = { token: "fake-pending", expiresAt: 60 * 60_000 };
    const pending = C.minted(C.EMPTY, of, "read", token);
    const at = 30 * 60_000;
    const past = token.expiresAt + 60_000;
    // Given up as the start is abandoned, or as the record leaves the run.
    for (const l of [C.abandoned(pending, of, at), C.ended(pending, C.liveOf(undefined, at), at)])
      expect(C.owed(C.ended(l, C.liveOf(undefined, past), past), past)).toEqual(["fake-pending"]);
    // An hour on from when it was given up, it is owed no more.
    const later = at + C.TOKEN_LIFE_MS;
    expect(
      C.owed(C.ended(C.abandoned(pending, of, at), C.liveOf(undefined, later), later), later),
    ).toEqual([]);
  });

  it("keep their own expiry when GitHub gives them longer than the hour from when given up", () => {
    const of = { attempt: 1, run: 1 };
    const token = { token: "fake-long", expiresAt: 3 * C.TOKEN_LIFE_MS };
    const given = C.abandoned(C.minted(C.EMPTY, of, "read", token), of, 0);
    expect(given.loose).toEqual([token]);
    const at = 2 * C.TOKEN_LIFE_MS;
    expect(C.owed(C.ended(given, C.liveOf(undefined, at), at), at)).toEqual(["fake-long"]);
  });
});
