// The runner's object, as logic over its ports: its storage, its alarm and the world its commands
// act on. It does only what the machine (`runner.ts`) says. Every event goes through `decide`: one
// transaction reads the record, steps the machine, and stores the next record, the commands it
// owes and the alarm, before anything is answered or run. Each owed command is checked as current
// against the record read just before it runs, then run, then struck in the transaction that
// takes its answer as the next event. A rebuild re-issues what is owed, and nothing else.
//
// No lock is held while a command runs, so the object answers other calls meanwhile: the slots'
// `confirm`, asked while a start waits on its lease, among them.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as R from "./runner.ts";

/** A command owed: stored with the record that owes it, struck once it has run. */
export interface Owed {
  readonly id: number;
  readonly command: Action;
}

/** A command that acts on the world: every one but the reply to a start. */
export type Action = Exclude<R.Command, { readonly _tag: "Reply" }>;

export interface Storage {
  readonly job: Effect.Effect<R.Job | undefined>;
  readonly putJob: (job: R.Job | undefined) => Effect.Effect<void>;
  /** In the order owed. */
  readonly owed: Effect.Effect<ReadonlyArray<Owed>>;
  /** Records `commands` as owed, each with an id after every id used before. */
  readonly owe: (commands: ReadonlyArray<Action>) => Effect.Effect<void>;
  readonly strike: (id: number) => Effect.Effect<void>;
  /** The last attempt begun, kept apart from the record, so no attempt is numbered twice. */
  readonly lastAttempt: Effect.Effect<number>;
  readonly setLastAttempt: (attempt: number) => Effect.Effect<void>;
  /** Deletes everything but the last attempt's number. */
  readonly purge: Effect.Effect<void>;
  /** Runs its effect alone, and all of it or none. */
  readonly transaction: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

/** The object's alarm. Set only inside a storage transaction, so it commits with the rows. */
export interface Alarm {
  readonly get: Effect.Effect<number | null>;
  readonly set: (at: number) => Effect.Effect<void>;
  readonly delete: Effect.Effect<void>;
}

/** What the commands act on. */
export interface World {
  /**
   * Runs `command`, and gives what it learned as the machine's event. A command that failed
   * gives none: the machine asks again on its own schedule. Each is bounded in time by its port:
   * nothing cuts a command short once it runs. `job`: the record it was found current against.
   */
  readonly run: (command: Action, job: R.Job | undefined) => Effect.Effect<R.Event | undefined>;
}

/** The machine the object runs: `runner.ts`'s, unless a test gives another. */
export interface Machine {
  readonly step: typeof R.step;
  readonly nextAlarm: typeof R.nextAlarm;
  readonly current: typeof R.current;
  readonly sent: typeof R.sent;
}
export const MACHINE: Machine = {
  step: R.step,
  nextAlarm: R.nextAlarm,
  current: R.current,
  sent: R.sent,
};

/** What a start is told when its attempt's answer did not come: ask again. */
const UNANSWERED: R.Reply = { _tag: "Refused", reason: "Accepting" };

const isReply = (c: R.Command): c is Extract<R.Command, { _tag: "Reply" }> => c._tag === "Reply";

export const serve = (storage: Storage, alarm: Alarm, world: World, machine = MACHINE) =>
  Effect.gen(function* () {
    /** Starts waiting on their attempt's answer. */
    const waiting = new Map<number, Deferred.Deferred<R.Reply>>();
    /**
     * Owed commands run one at a time, in the order owed, by one drain, which reads what is owed
     * again after each. A call that finds it running leaves its commands to it, and is not held
     * up behind a command in flight.
     */
    let draining = false;
    let idle: Deferred.Deferred<void> | undefined;
    const settle = Effect.suspend(() => {
      draining = false;
      const d = idle;
      idle = undefined;
      return d === undefined ? Effect.void : Deferred.succeed(d, undefined);
    });
    /** Waits until no drain runs. */
    const settled = Effect.suspend(() => {
      if (!draining) return Effect.void;
      idle ??= Deferred.makeUnsafe<void>();
      return Deferred.await(idle);
    });

    /**
     * Sets the alarm to the machine's next for `job`, which is never before now. An alarm already
     * due is left to fire, since moving it would put it back.
     */
    const schedule = (job: R.Job | undefined, now: number) =>
      Effect.gen(function* () {
        const set = yield* alarm.get;
        if (set !== null && set <= now) return;
        const want = job === undefined ? null : machine.nextAlarm(job, now);
        if (want === null) {
          if (set !== null) yield* alarm.delete;
        } else if (want !== set) yield* alarm.set(want);
      });

    /** One step, inside the caller's transaction: what it replies, with the record stored. */
    const stepIn = (e: R.Event) =>
      Effect.gen(function* () {
        const job = yield* storage.job;
        const now = yield* Clock.currentTimeMillis;
        const next = machine.step(job, e, now);
        if (next.job !== job) yield* storage.putJob(next.job);
        const owed = next.effects.filter((c): c is Action => !isReply(c));
        if (owed.length > 0) yield* storage.owe(owed);
        yield* schedule(next.job, now);
        return next.effects.filter(isReply).map((c) => c.reply);
      });

    /** Hands each reply to the start waiting on `attempt`, if one is. */
    const answer = (attempt: number | undefined, replies: ReadonlyArray<R.Reply>) =>
      Effect.gen(function* () {
        const d = attempt === undefined ? undefined : waiting.get(attempt);
        for (const r of replies) if (d !== undefined) yield* Deferred.succeed(d, r);
      });

    const attemptOf = (e: R.Event) => ("attempt" in e ? e.attempt : undefined);

    /** Runs what is owed, in order, each only while it is still the job's. */
    const owedRun = Effect.gen(function* () {
      for (;;) {
        const next = yield* storage.transaction(
          Effect.gen(function* () {
            const [first] = yield* storage.owed;
            if (first === undefined) return undefined;
            const job = yield* storage.job;
            if (machine.current(job, first.command)) {
              // Every send recorded before it is made, in the transaction that finds it current:
              // one run again after an eviction is told apart from the first.
              const record = machine.sent(first.command);
              if (record === undefined) return { ...first, job };
              yield* stepIn(record);
              // The record may have moved the job on: sent only while still the job's.
              const recorded = yield* storage.job;
              if (machine.current(recorded, first.command)) return { ...first, job: recorded };
            }
            yield* storage.strike(first.id);
            return "late" as const;
          }),
        );
        if (next === undefined) return;
        if (next === "late") continue;
        const answered = yield* world.run(next.command, next.job);
        if (next.command._tag === "Purge") {
          // Deleted only while no attempt has begun since the purge was owed.
          yield* storage.transaction(
            Effect.gen(function* () {
              yield* storage.strike(next.id);
              if ((yield* storage.job) === undefined) yield* storage.purge;
            }),
          );
          continue;
        }
        const replies = yield* storage.transaction(
          Effect.gen(function* () {
            yield* storage.strike(next.id);
            return answered === undefined ? [] : yield* stepIn(answered);
          }),
        );
        if (answered !== undefined) yield* answer(attemptOf(answered), replies);
      }
    });

    /** Not cut short when its caller is: what is owed is run to the end, or the object is gone. */
    const drain = Effect.suspend(() => {
      if (draining) return Effect.void;
      draining = true;
      return owedRun.pipe(Effect.ensuring(settle), Effect.uninterruptible);
    });

    /** An event from outside: stepped, stored, then what it owes run. */
    const event = (e: R.Event) =>
      Effect.gen(function* () {
        yield* answer(attemptOf(e), yield* storage.transaction(stepIn(e)));
        yield* drain;
      });

    /**
     * A requester's start, numbered after every attempt begun. A start that begins an attempt is
     * answered once its lease and the PR are read; one that does not, at once.
     */
    const start = (request: R.Job["request"], digest: string) =>
      Effect.gen(function* () {
        const d = yield* Deferred.make<R.Reply>();
        const { attempt, replies } = yield* storage.transaction(
          Effect.gen(function* () {
            const attempt = (yield* storage.lastAttempt) + 1;
            const replies = yield* stepIn({ _tag: "Start", request, digest, attempt });
            if ((yield* storage.job)?.attempt === attempt) yield* storage.setLastAttempt(attempt);
            return { attempt, replies };
          }),
        );
        const [now] = replies;
        if (now !== undefined) return now;
        waiting.set(attempt, d);
        yield* Effect.andThen(drain, settled).pipe(
          Effect.ensuring(Effect.sync(() => waiting.delete(attempt))),
        );
        return (yield* Deferred.isDone(d)) ? yield* Deferred.await(d) : UNANSWERED;
      });

    /** The alarm: what is owed, then the machine's tick and what it owes. */
    const tick = Effect.andThen(drain, event({ _tag: "Alarm" }));

    // A rebuilt object owes what its last instance did not finish: the alarm, due now, runs it.
    yield* storage.transaction(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const job = yield* storage.job;
        const set = yield* alarm.get;
        if ((yield* storage.owed).length === 0) yield* schedule(job, now);
        else if (set === null || set > now) yield* alarm.set(now);
      }),
    );

    return {
      start,
      event,
      alarm: tick,
      /** The record as it is stored. */
      job: storage.transaction(storage.job),
    };
  });
