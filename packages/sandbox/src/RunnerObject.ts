// The runner's object, as logic over its ports: its storage, its alarm and the world its commands
// act on. It does only what the machine (`runner.ts`) says. Every event goes through `stepIn`: one
// transaction reads the record, steps the machine, and stores the next record, the commands it
// owes and the alarm, before anything is answered or run. Each owed command is checked as current
// against the record read just before it runs, then run, then struck in the transaction that
// takes its answer as the next event. A rebuild re-issues what is owed, and nothing else.
//
// What it holds to, whatever is evicted between any two of its steps:
// - owed work is always woken: while anything is owed, the alarm is set no later than when the
//   first of it is next to be tried, in the transaction that owes it or picks it to run;
// - one command never stops another: the drain runs in rounds, each trying every command due
//   once before any is tried again, however long a call takes or however it ends; a failed one is
//   tried again at its retry, in a later round; a start waiting on the drain is let go as each
//   round ends; and the alarm steps the machine before it runs what is owed;
// - a purge is judged by the attempt it names, in the transaction that deletes: it deletes that
//   attempt's record and files, never a later one's, and never what is owed.
//
// No lock is held while a command runs, so the object answers other calls meanwhile: the slots'
// `confirm`, asked while a start waits on its lease, among them.
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as R from "./runner.ts";
import { reached } from "./time.ts";

/** A command owed: stored with the record that owes it, struck once it has run. */
export interface Owed {
  readonly id: number;
  readonly command: Action;
  /**
   * When the alarm tries it, if nothing has first: its first retry once owed, which the object
   * runs at once; once picked to run, its next.
   */
  readonly at: number;
  /** How many times it was picked to run. */
  readonly tries: number;
}

/** When a command picked to run is tried again, if it has not answered by then. */
export const retryAfter = (tries: number) => R.STOP_TICK_MS * 2 ** Math.min(tries, 6);

/** A command that acts on the world: every one but the reply to a start. */
export type Action = Exclude<R.Command, { readonly _tag: "Reply" }>;

export interface Storage {
  readonly job: Effect.Effect<R.Job | undefined>;
  readonly putJob: (job: R.Job | undefined) => Effect.Effect<void>;
  /** In the order owed. */
  readonly owed: Effect.Effect<ReadonlyArray<Owed>>;
  /**
   * Records `commands` as owed at `at`, each with an id after every id used before, as tried
   * `tries` times already (none: never tried, run at once).
   */
  readonly owe: (
    commands: ReadonlyArray<Action>,
    at: number,
    tries?: number,
  ) => Effect.Effect<void>;
  /** Picks the command to run: tried once more, and next at `at`. */
  readonly retry: (id: number, at: number) => Effect.Effect<void>;
  readonly strike: (id: number) => Effect.Effect<void>;
  /** The last attempt begun, kept apart from the record, so no attempt is numbered twice. */
  readonly lastAttempt: Effect.Effect<number>;
  readonly setLastAttempt: (attempt: number) => Effect.Effect<void>;
  /**
   * Deletes the record if it is of `attempt` or an earlier one, and what that attempt stored;
   * never what is owed, nor the last attempt's number.
   */
  readonly purge: (attempt: number) => Effect.Effect<void>;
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
/**
 * A transaction of the object's, at the one time it reads: it ends by keeping the world's rule
 * (`World.keep`) and setting the alarm from what it leaves.
 */
export type Commit = <A, E>(f: (now: number) => Effect.Effect<A, E>) => Effect.Effect<A, E>;

export interface World {
  /**
   * Runs `command`, and gives what it learned as the machine's event, or nothing when it learned
   * nothing. One that fails, or dies, did not answer: it is tried again on its own schedule. Each
   * is bounded in time by its port: nothing cuts a command short once it runs. `job`: the record
   * it was found current against. Never runs a purge: the object does that itself.
   */
  readonly run: (
    command: Action,
    job: R.Job | undefined,
    commit: Commit,
  ) => Effect.Effect<R.Event | undefined, unknown>;
  /**
   * What the machine judges a step of `job` by (`R.Facts`), read in that step's transaction at
   * the time it reads: none given, no calls are in flight.
   */
  readonly facts?: (job: R.Job, now: number) => Effect.Effect<R.Facts>;
  /** What the world keeps true of its own rows, in every transaction, before its alarm is set. */
  readonly keep?: (now: number) => Effect.Effect<void>;
  /**
   * What is written of a command about to run, in the transaction that finds it current and
   * records its send: what it needs stored before it is sent, judged against the same record.
   */
  readonly record?: (command: Action, job: R.Job) => Effect.Effect<void>;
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
    /** A drain was asked for while one ran: the running one goes round again before it settles. */
    let again = false;
    /** A command the drain picked is in flight: from the transaction that picks it to its answer. */
    let flying = false;
    /** The owed command whose call is under way, if any: its send is in flight. */
    let sending: number | undefined;
    let idle: Deferred.Deferred<void> | undefined;
    /** When the machine's alarm is due for `job`: as stored, or, for a record from before, now. */
    const tickOf = (job: R.Job, now: number) => job.tickAt ?? machine.nextAlarm(job, now);
    /**
     * The drain is over: the alarm is set for what is left, should no drain run it. Whatever that
     * transaction does, a call waiting on the drain is let go.
     */
    const settle = Effect.suspend(() => {
      const d = idle;
      idle = undefined;
      return commit(() => Effect.void).pipe(
        Effect.ensuring(d === undefined ? Effect.void : Deferred.succeed(d, undefined)),
      );
    });
    /** Lets go whoever waits on the drain, which runs on. */
    const release = Effect.suspend(() => {
      const d = idle;
      idle = undefined;
      return d === undefined ? Effect.void : Deferred.succeed(d, undefined);
    });
    /** Waits until no drain runs, or the one running has ended a round. */
    const settled = Effect.suspend(() => {
      if (!draining) return Effect.void;
      idle ??= Deferred.makeUnsafe<void>();
      return Deferred.await(idle);
    });

    /**
     * Sets the alarm, inside the transaction, from what it leaves: the first of the record's tick
     * and when what is owed is next to be tried, and none only when there is neither. Never
     * before now: an alarm due fires at once. While a command is in flight, what is due is the
     * drain's to send, and the alarm is only there should the object be evicted: never before
     * `STOP_TICK_MS` from now, so an alarm cannot set itself for now again while a command waits
     * on its answer. Otherwise an alarm already due is left where it is while something is due.
     */
    const schedule = (now: number) =>
      Effect.gen(function* () {
        const job = yield* storage.job;
        let first = job === undefined ? Infinity : tickOf(job, now);
        for (const o of yield* storage.owed) if (o.at < first) first = o.at;
        const floor = flying ? now + R.STOP_TICK_MS : now;
        const want = first === Infinity ? null : Math.max(floor, first);
        const set = yield* alarm.get;
        if (want === null) {
          if (set !== null) yield* alarm.delete;
        } else if (!(set !== null && reached(set, now) && reached(want, now)) && want !== set)
          yield* alarm.set(want);
      });

    /**
     * `f`, at the one time it reads, in one transaction that ends by setting the alarm from what it
     * leaves: rows and alarm commit together, or neither does. A failure is the caller's.
     */
    const commit: Commit = (f) =>
      storage.transaction(
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.tap(f(now), () =>
            Effect.andThen(world.keep === undefined ? Effect.void : world.keep(now), schedule(now)),
          ),
        ),
      );

    /**
     * One step, inside the caller's transaction, at the time it read: what it replies, with the
     * record stored.
     */
    const stepIn = (e: R.Event, now: number) =>
      Effect.gen(function* () {
        const job = yield* storage.job;
        const facts = job === undefined ? undefined : yield* world.facts?.(job, now) ?? Effect.void;
        const next = machine.step(job, e, now, facts ?? R.SETTLED);
        // The machine's next tick, fixed as the record enters a state, or takes its tick: only
        // then, so no step that only counts, as a send recorded, puts it back.
        const moved =
          e._tag === "Alarm" ||
          (next.job !== undefined &&
            (job === undefined ||
              job.attempt !== next.job.attempt ||
              R.stateOf(job) !== R.stateOf(next.job)));
        const stored =
          next.job === undefined || !moved
            ? next.job
            : { ...next.job, tickAt: machine.nextAlarm(next.job, now) };
        if (stored !== job) yield* storage.putJob(stored);
        const owed = next.effects.filter((c): c is Action => !isReply(c));
        // A start of a run that has one still to be sent is not owed again: that one is the run's
        // start. One whose send is in flight is no such start: it is struck as it answers.
        const held = owed.some((c) => c._tag === "StartContainer")
          ? (yield* storage.owed).filter((o) => o.id !== sending)
          : [];
        const fresh = owed.filter(
          (c) =>
            c._tag !== "StartContainer" ||
            !held.some(
              (o) =>
                o.command._tag === "StartContainer" &&
                o.command.attempt === c.attempt &&
                o.command.run === c.run,
            ),
        );
        // One sent before is owed as its next paced retry, as one unanswered would be; never at
        // once, and counted from the same number, with the run, through an eviction.
        const paced = (c: Action) => c._tag === "StartContainer" && (c.sent ?? 0) > 0;
        const first = fresh.filter((c) => !paced(c));
        if (first.length > 0) yield* storage.owe(first, now + retryAfter(0));
        for (const c of fresh.filter(paced)) {
          const { sent, after } = c as { readonly sent: number; readonly after?: number };
          yield* storage.owe([c], (after ?? now) + retryAfter(sent - 1), sent);
        }
        return next.effects.filter(isReply).map((c) => c.reply);
      });

    /** Hands each reply to the start waiting on `attempt`, if one is. */
    const answer = (attempt: number | undefined, replies: ReadonlyArray<R.Reply>) =>
      Effect.gen(function* () {
        const d = attempt === undefined ? undefined : waiting.get(attempt);
        for (const r of replies) if (d !== undefined) yield* Deferred.succeed(d, r);
      });

    const attemptOf = (e: R.Event) => ("attempt" in e ? e.attempt : undefined);

    /**
     * Runs what is owed and due, in the order owed, each only while it is still the job's, in
     * rounds: a round tries each command due once, those owed during it among them, before any is
     * tried again, however long a call takes or however often it fails. Whoever waits on the drain
     * is let go as each round ends, after at most one call to each command. One picked to run is
     * given its retry, and the alarm set for it, before it runs: if it never answers, it is tried
     * again then, in a later round.
     */
    const owedRun = Effect.gen(function* () {
      let tried = new Set<number>();
      for (;;) {
        const next = yield* commit((now) =>
          Effect.gen(function* () {
            const job = yield* storage.job;
            // No longer the job's, struck at once; else due and not yet tried this round: never
            // tried, or past its retry.
            const first = (yield* storage.owed).find(
              (o) =>
                (o.command._tag !== "Purge" && !machine.current(job, o.command, now)) ||
                (!tried.has(o.id) && (o.tries === 0 || reached(o.at, now))),
            );
            if (first === undefined) return undefined;
            const c = first.command;
            if (c._tag === "Purge") {
              yield* storage.purge(c.attempt);
              yield* storage.strike(first.id);
              return "done" as const;
            }
            if (machine.current(job, c, now)) {
              // Every send recorded before it is made, in the transaction that finds it current:
              // one run again after an eviction is told apart from the first.
              const record = machine.sent(c);
              if (record !== undefined) yield* stepIn(record, now);
              // The record may have moved the job on: sent only while still the job's.
              const recorded = yield* storage.job;
              if (machine.current(recorded, c, now)) {
                if (recorded !== undefined && world.record !== undefined)
                  yield* world.record(c, recorded);
                yield* storage.retry(first.id, now + retryAfter(first.tries));
                // In flight from here: this transaction's alarm is past the floor.
                flying = true;
                return { ...first, job: recorded };
              }
            }
            yield* storage.strike(first.id);
            return "done" as const;
          }),
        );
        if (next === undefined) {
          // The round is over: every command due was tried once. Another, if any was.
          if (tried.size === 0) return;
          tried = new Set();
          yield* release;
          continue;
        }
        if (next === "done") continue;
        tried.add(next.id);
        sending = next.id;
        const answered = yield* Effect.exit(
          Effect.ensuring(
            world.run(next.command, next.job, commit),
            Effect.sync(() => {
              sending = undefined;
            }),
          ),
        );
        flying = false;
        // Not answered: left owed, to be tried at its retry.
        if (answered._tag === "Failure") continue;
        const replies = yield* commit((now) =>
          Effect.gen(function* () {
            yield* storage.strike(next.id);
            return answered.value === undefined ? [] : yield* stepIn(answered.value, now);
          }),
        );
        if (answered.value !== undefined) yield* answer(attemptOf(answered.value), replies);
      }
    });

    /**
     * Runs what is owed, unless a drain already runs it, which then goes round again. Not cut short
     * when its caller is: what is owed is run to the end, or the object is gone. Then settled: the
     * alarm set for what is left, and whoever waits on the drain let go. The drain's failure, else
     * the settling's, is the caller's.
     */
    const drainRun = Effect.uninterruptible(
      Effect.gen(function* () {
        for (;;) {
          const ran = yield* Effect.exit(owedRun);
          // Round again, or over, decided and let go in one step: a drain asked for before it is
          // run again here; one asked for after finds none running and runs its own.
          const over = yield* Effect.sync(() => {
            const round = again && ran._tag === "Success";
            again = false;
            if (!round) {
              draining = false;
              flying = false;
            }
            return !round;
          });
          if (!over) continue;
          const settled = yield* Effect.exit(settle);
          return yield* ran._tag === "Failure" ? ran : settled;
        }
      }),
    );
    const drain = Effect.suspend(() => {
      if (draining) {
        again = true;
        return Effect.void;
      }
      draining = true;
      return drainRun;
    });
    /**
     * Runs what is owed without waiting on it, running from here on: the commit armed the alarm,
     * which runs it too.
     */
    const drainLater = Effect.suspend(() => {
      if (draining) {
        again = true;
        return Effect.void;
      }
      draining = true;
      return Effect.asVoid(Effect.forkDetach(Effect.ignore(drainRun)));
    });

    /** An event from outside: stepped, stored, then what it owes run. */
    const event = (e: R.Event) =>
      Effect.gen(function* () {
        // A reply goes to the start waiting on its attempt: an event that names none (a cancel)
        // is about the attempt the record holds as it is taken.
        const { attempt, replies } = yield* commit((now) =>
          Effect.gen(function* () {
            const attempt = attemptOf(e) ?? (yield* storage.job)?.attempt;
            return { attempt, replies: yield* stepIn(e, now) };
          }),
        );
        yield* answer(attempt, replies);
        yield* drain;
      });

    /**
     * A requester's start, numbered after every attempt begun. A start that begins an attempt is
     * answered once its lease and the PR are read; one that does not, at once.
     */
    const start = (request: R.Job["request"], digest: string) =>
      Effect.gen(function* () {
        const d = yield* Deferred.make<R.Reply>();
        const { attempt, replies } = yield* commit((now) =>
          Effect.gen(function* () {
            const attempt = (yield* storage.lastAttempt) + 1;
            const replies = yield* stepIn({ _tag: "Start", request, digest, attempt }, now);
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

    /**
     * The alarm. While a drain runs, it does nothing but set the alarm again, past the floor: what
     * is due is the drain's. Else the machine's tick, only when the machine's own alarm is due, not
     * when the alarm woke for what is owed; then what is owed and due. Its transaction sets the
     * alarm again whatever it steps, so an alarm that fires and finds nothing due leaves one for
     * what is next. A failure is the handler's, and the platform runs it again.
     */
    const tick = Effect.suspend(() =>
      draining
        ? commit(() => Effect.void)
        : Effect.gen(function* () {
            const replies = yield* commit((now) =>
              Effect.gen(function* () {
                const job = yield* storage.job;
                return job !== undefined && reached(tickOf(job, now), now)
                  ? yield* stepIn({ _tag: "Alarm" }, now)
                  : [];
              }),
            );
            yield* answer(undefined, replies);
            yield* drain;
          }),
    );

    // A rebuilt object owes what its last instance did not finish: each at its time, on the alarm.
    yield* commit(() => Effect.void);

    /**
     * `f`, given the machine's step and the one time the transaction reads, in one transaction
     * with what it reads and writes: a call's own state and the machine's event commit together,
     * or neither does.
     */
    const transact = <A>(
      f: (
        step: (e: R.Event) => Effect.Effect<ReadonlyArray<R.Reply>>,
        now: number,
      ) => Effect.Effect<A>,
    ) => commit((now) => f((e) => stepIn(e, now), now));
    /** `transact`, then what it owes runs. */
    const within = <A>(
      f: (
        step: (e: R.Event) => Effect.Effect<ReadonlyArray<R.Reply>>,
        now: number,
      ) => Effect.Effect<A>,
    ) => Effect.andThen(transact(f), (a) => Effect.as(drain, a));

    return {
      start,
      event,
      transact,
      within,
      /** Runs what is owed, unless a drain already runs it. */
      drain,
      drainLater,
      /** Waits until no drain runs, or the one running has ended a round. */
      settled,
      alarm: tick,
      /** Whether a drain runs now: what the alarm's floor reads. */
      draining: Effect.sync(() => draining),
      /** The record as it is stored. */
      job: storage.transaction(storage.job),
    };
  });
