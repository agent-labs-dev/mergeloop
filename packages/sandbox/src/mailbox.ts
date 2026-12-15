// The job's mailbox: what the job program's container reaches at `job.mergeloop.internal`, as
// logic over its ports: the record it keeps for the running container, the store the parts go
// to, and the runner's machine, which alone says who may speak. The caller is what the platform
// bound to the intercept, never anything in the request. Everything is bounded before anything
// is stored, and the result is what was committed before "done", nothing after.
import {
  ANSWER_FILE,
  BUNDLE_FILE,
  MAX_BUNDLE_BYTES,
  OUTPUT_FILES,
  RESULT_FILE,
  REVIEW_FILE,
} from "@mergeloop/protocol";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";
import * as R from "./runner.ts";

const KiB = 1024;
const MiB = 1024 * KiB;

/** A part's most: the job program's 16 MiB chunk, and room for its framing. */
export const PART_MAX = 16 * MiB + KiB;
export const IN_FLIGHT_MAX = 2;
export const PARTS_MAX = 32;

export type OutputFile = (typeof OUTPUT_FILES)[number];
export const FILE_MAX: Record<OutputFile, number> = {
  [BUNDLE_FILE]: MAX_BUNDLE_BYTES,
  [RESULT_FILE]: MiB,
  [REVIEW_FILE]: 2 * MiB,
  [ANSWER_FILE]: 64 * KiB,
};
// The files' budgets sum to 203 MiB and 64 KiB, inside the job's 216 MiB: no total is kept apart.

/** Who is calling: the attempt and container run the platform bound to the intercept. */
export interface Caller {
  readonly attempt: number;
  readonly run: number;
}

/**
 * The JobBox run that may speak at `now`, the object's clock: the machine's running one, until its
 * result or its deadline, whether or not the alarm has run.
 */
export const jobboxRun = (job: R.Job | undefined, now: number): Caller | undefined =>
  job?.phase._tag === "Running" && job.phase.ending === undefined && !R.pastDeadline(job, now)
    ? { attempt: job.attempt, run: job.phase.run }
    : undefined;

export interface Reserved {
  readonly name: OutputFile;
  readonly seq: number;
  readonly length: number;
}

export interface Part extends Reserved {
  readonly sha256: string;
}

export interface PartKey extends Caller {
  readonly name: OutputFile;
  readonly seq: number;
}
export const partKey = (k: PartKey) => `${k.attempt}/${k.run}/${k.name}/${k.seq}`;

/** A reservation whose bytes may be in the store with no part: counted until they are deleted. */
export interface Abandoned extends PartKey {
  readonly length: number;
}

/**
 * The running container's mailbox. A reservation is recorded before any byte is stored, and its
 * record outlives a rebuild: it ends as a part, or abandoned until its bytes are deleted.
 */
export interface Box extends Caller {
  readonly specServed: boolean;
  /** Reservations made, every one: no sequence number is used twice, nor past `PARTS_MAX`. */
  readonly nextSeq: number;
  /** Reserved, being stored by this instance of the object. */
  readonly open: ReadonlyArray<Reserved>;
  readonly parts: ReadonlyArray<Part>;
  /** This run's, and any earlier run's whose box this one replaced. */
  readonly abandoned: ReadonlyArray<Abandoned>;
  readonly done: boolean;
  /**
   * What done was answered, once the machine took its result or refused it: what done says, asked
   * again. None while its files are being checked, or before.
   */
  readonly answered?: Answer;
}

/** The bytes a run's file has taken: what is open, committed, and abandoned but not yet deleted. */
export const used = (box: Box, name: OutputFile): number => {
  const mine = (a: Abandoned) => a.attempt === box.attempt && a.run === box.run;
  return [...box.open, ...box.parts, ...box.abandoned.filter(mine)]
    .filter((r) => r.name === name)
    .reduce((n, r) => n + r.length, 0);
};

export interface Storage {
  /** The runner machine's record. */
  readonly job: Effect.Effect<R.Job | undefined>;
  /** The attempt's spec, until it is served. */
  readonly spec: Effect.Effect<string | undefined>;
  readonly forgetSpec: Effect.Effect<void>;
  readonly box: Effect.Effect<Box | undefined>;
  readonly putBox: (box: Box) => Effect.Effect<void>;
  /** Runs its effect alone, and all of it or none. */
  readonly transaction: <A, E>(effect: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

/** A request body: the logic hands it on untouched, or cancels it. */
export interface Body {
  readonly cancel: Effect.Effect<void>;
}

export class PartFailed extends Data.TaggedError("PartFailed")<{ readonly reason: string }> {}

/**
 * The part store. Only the mailbox's own `upload` calls `put`, from inside the object's instance
 * that made the reservation, so no store outlives that instance: once the object is activated
 * again, nothing the last instance reserved can still be writing.
 */
export interface Parts {
  /** Stores exactly `length` bytes of `body`; any other count fails and keeps nothing. */
  readonly put: (
    key: PartKey,
    body: Body,
    length: number,
  ) => Effect.Effect<{ readonly sha256: string }, PartFailed>;
  /** Deletes the part, if it is there. */
  readonly delete: (key: PartKey) => Effect.Effect<void, PartFailed>;
}

export type Answer =
  | { readonly _tag: "Spec"; readonly body: string; readonly event: R.Event }
  | { readonly _tag: "Stored"; readonly part: Part }
  /** What was committed before done, in the order reserved: the result to validate. */
  | { readonly _tag: "Done"; readonly parts: ReadonlyArray<Part> }
  | { readonly _tag: "Refused"; readonly status: number; readonly reason: string };

const refused = (status: number, reason: string): Answer => ({ _tag: "Refused", status, reason });
const NOT_YOURS = refused(404, "not this job's running container");

const isOutput = (name: string): name is OutputFile =>
  (OUTPUT_FILES as ReadonlyArray<string>).includes(name);

const same = (a: Caller, b: Caller) => a.attempt === b.attempt && a.run === b.run;

/**
 * The mailbox over `storage` and `parts`. Built on every activation, when it first abandons the
 * reservations its last instance left open (no upload outlives the instance that took it, as
 * `Parts` says) and deletes every abandoned reservation's bytes. A reservation's bytes are
 * deleted only once nothing is writing them, and its record goes only once they are deleted. A
 * deletion that fails leaves the record, and its bytes counted, for the next: at the next
 * activation, after an upload ends abandoned, or at done.
 */
export const make = (storage: Storage, parts: Parts) =>
  Effect.gen(function* () {
    /** The parts this instance is storing: not to be deleted until their store returns. */
    const writing = new Set<string>();

    /** Whether the machine says `c` may speak, at the time its transaction read. */
    const live = (c: Caller, now: number) =>
      Effect.gen(function* () {
        const run = jobboxRun(yield* storage.job, now);
        return run !== undefined && same(run, c);
      });

    /** The caller's box, if it may speak; a fresh one on its first call. */
    const mine = (c: Caller, now: number) =>
      Effect.gen(function* () {
        if (!(yield* live(c, now))) return undefined;
        const box = yield* storage.box;
        if (box !== undefined && same(box, c)) return box;
        // Another run's box: what it had open or abandoned stays recorded, as abandoned.
        const left =
          box === undefined ? [] : [...box.abandoned, ...box.open.map((r) => ({ ...box, ...r }))];
        return {
          ...fresh(c),
          abandoned: left.map(({ attempt, run, name, seq, length }) => ({
            attempt,
            run,
            name,
            seq,
            length,
          })),
        };
      });

    /**
     * Moves `r` from `c`'s open reservations to abandoned. Not open, it is abandoned already: a
     * record goes only once its bytes are deleted, and no sweep deletes what is being written.
     */
    const abandon = (c: Caller, r: Reserved) =>
      Effect.gen(function* () {
        const box = yield* storage.box;
        if (box === undefined || !same(box, c) || !box.open.some((o) => o.seq === r.seq)) return;
        yield* storage.putBox({
          ...box,
          open: box.open.filter((o) => o.seq !== r.seq),
          abandoned: [...box.abandoned, { ...c, name: r.name, seq: r.seq, length: r.length }],
        });
      });

    /** Deletes the bytes of every abandoned reservation, each record only once its bytes are gone. */
    const sweep = Effect.gen(function* () {
      const box = yield* storage.transaction(storage.box);
      for (const a of box?.abandoned ?? []) {
        if (writing.has(partKey(a))) continue;
        const gone = yield* parts.delete(a).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        );
        if (!gone) continue;
        yield* storage.transaction(
          Effect.gen(function* () {
            const now = yield* storage.box;
            if (now !== undefined)
              yield* storage.putBox({
                ...now,
                abandoned: now.abandoned.filter((x) => partKey(x) !== partKey(a)),
              });
          }),
        );
      }
    });

    yield* storage.transaction(
      Effect.gen(function* () {
        const box = yield* storage.box;
        if (box === undefined || box.open.length === 0) return;
        yield* storage.putBox({
          ...box,
          open: [],
          abandoned: [
            ...box.abandoned,
            ...box.open.map((r) => ({ attempt: box.attempt, run: box.run, ...r })),
          ],
        });
      }),
    );
    yield* sweep;

    /**
     * The spec, inside the caller's transaction, which takes its event with it. Served once: marked
     * served and forgotten as it is served, and refused once served, whatever is stored.
     */
    const specIn = (c: Caller, now: number): Effect.Effect<Answer> =>
      Effect.gen(function* () {
        const box = yield* mine(c, now);
        if (box === undefined) return NOT_YOURS;
        const body = yield* storage.spec;
        if (box.specServed || body === undefined) return refused(410, "the spec was served");
        yield* storage.putBox({ ...box, specServed: true });
        yield* storage.forgetSpec;
        return { _tag: "Spec", body, event: { _tag: "SpecFetched", ...c } } as const;
      });
    const spec = (c: Caller): Effect.Effect<Answer> =>
      storage.transaction(Effect.flatMap(Clock.currentTimeMillis, (now) => specIn(c, now)));

    /**
     * A place for the part, recorded with its bytes counted and marked as being written, in one
     * transaction: no sweep finds it without its writer. Or why not.
     */
    const reserve = (c: Caller, name: OutputFile, length: number) =>
      storage.transaction(
        Effect.gen(function* () {
          const box = yield* mine(c, yield* Clock.currentTimeMillis);
          if (box === undefined) return NOT_YOURS;
          if (!box.specServed) return refused(409, "the spec was not fetched");
          if (box.done) return refused(409, "done already");
          if (box.open.length >= IN_FLIGHT_MAX) return refused(429, "two parts in flight");
          if (box.nextSeq >= PARTS_MAX) return refused(413, `${PARTS_MAX} parts already`);
          if (used(box, name) + length > FILE_MAX[name])
            return refused(413, `past ${name}'s budget`);
          const r: Reserved = { name, seq: box.nextSeq, length };
          yield* storage.putBox({ ...box, nextSeq: box.nextSeq + 1, open: [...box.open, r] });
          writing.add(partKey({ ...c, name, seq: r.seq }));
          return r;
        }),
      );

    /**
     * Ends a reservation whose bytes are stored: a part, if the machine still says the caller may
     * speak and done has not come; else abandoned, and its bytes deleted.
     */
    const commit = (c: Caller, r: Reserved, sha256: string) =>
      Effect.gen(function* () {
        const answer = yield* storage.transaction(
          Effect.gen(function* () {
            const box = yield* storage.box;
            const held =
              box !== undefined && same(box, c) ? box.open.find((o) => o.seq === r.seq) : undefined;
            // Another run's box took it over, as abandoned, while it was stored.
            if (box === undefined || held === undefined)
              return refused(409, "the part was dropped");
            const speaks = yield* live(c, yield* Clock.currentTimeMillis);
            if (!speaks || box.done) {
              yield* abandon(c, r);
              return refused(
                409,
                speaks ? "done already" : "no longer this job's running container",
              );
            }
            const part: Part = { ...held, sha256 };
            yield* storage.putBox({
              ...box,
              open: box.open.filter((o) => o !== held),
              parts: [...box.parts, part],
            });
            return { _tag: "Stored", part } as const;
          }),
        );
        if (answer._tag !== "Stored") yield* sweep;
        return answer;
      });

    /** Ends a reservation whose store failed or was cut off: abandoned, and its bytes deleted. */
    const drop = (c: Caller, r: Reserved) =>
      Effect.andThen(storage.transaction(abandon(c, r)), sweep);

    /**
     * An upload, run whole: no interruption lands until it has ended, but while the store reads
     * the body. Who owns the reservation and the body at each step:
     *
     * | Step                                          | Reservation              | Body              |
     * | --------------------------------------------- | ------------------------ | ----------------- |
     * | checked: name, length, bounds                 | none                     | the upload's exit |
     * | reserved: recorded open and marked as written | this upload, as writer   | the upload's exit |
     * | storing: the store reads the body             | this upload, as writer   | the store         |
     * | stored, or failed or cut off: writer cleared  | this upload: commit/drop | the upload's exit |
     * | evicted at any step                           | the next activation      | gone with it      |
     *
     * The exit cancels the body on every end but "stored": a refusal, a failure, or a cut.
     */
    const upload = (
      c: Caller,
      name: string,
      length: number | undefined,
      body: Body,
    ): Effect.Effect<Answer> =>
      Effect.uninterruptibleMask((restore) =>
        stored(c, name, length, body, restore).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && exit.value._tag === "Stored" ? Effect.void : body.cancel,
          ),
        ),
      );

    const stored = (
      c: Caller,
      name: string,
      length: number | undefined,
      body: Body,
      restore: <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<Answer> =>
      Effect.gen(function* () {
        if (!isOutput(name)) return refused(404, "not an output file");
        if (length === undefined) return refused(411, "a length is required");
        if (!Number.isSafeInteger(length) || length < 1) return refused(400, "an empty part");
        if (length > PART_MAX) return refused(413, "a part past 16 MiB");
        const r = yield* reserve(c, name, length);
        if ("_tag" in r) return r;
        const key = { ...c, name, seq: r.seq };
        const put = yield* Effect.exit(restore(parts.put(key, body, length)));
        writing.delete(partKey(key));
        if (Exit.isSuccess(put)) return yield* commit(c, r, put.value.sha256);
        yield* drop(c, r);
        return refused(502, "the part was not stored");
      });

    /**
     * Fixes the result, inside the caller's transaction, at the time it read: the parts committed
     * so far, in the order reserved. A part still being stored is abandoned when it lands. Asked
     * again once done was answered, the same answer; until then, the parts again. Then `sweep`,
     * once it has committed.
     */
    const doneIn = (c: Caller, now: number): Effect.Effect<Answer> =>
      Effect.gen(function* () {
        const held = yield* storage.box;
        if (held !== undefined && same(held, c) && held.answered !== undefined)
          return held.answered;
        const box = held !== undefined && same(held, c) && held.done ? held : yield* mine(c, now);
        if (box === undefined) return NOT_YOURS;
        if (!box.specServed) return refused(409, "the spec was not fetched");
        if (!box.done) yield* storage.putBox({ ...box, done: true });
        return { _tag: "Done", parts: [...box.parts].sort((a, b) => a.seq - b.seq) } as const;
      });
    const done = (c: Caller): Effect.Effect<Answer> =>
      Effect.andThen(
        storage.transaction(Effect.flatMap(Clock.currentTimeMillis, (now) => doneIn(c, now))),
        (a) => Effect.as(sweep, a),
      );

    return { spec, specIn, upload, done, doneIn, sweep };
  });

const fresh = (c: Caller): Box => ({
  ...c,
  specServed: false,
  nextSeq: 0,
  open: [],
  parts: [],
  abandoned: [],
  done: false,
});

/** Storage in memory, which outlives the mailboxes made over it; yields between reads and writes. */
export const memoryStorage = (job: R.Job | undefined, spec: string | undefined) => {
  let box: Box | undefined;
  let held = spec;
  const lock = Semaphore.makeUnsafe(1);
  const op = <A>(f: () => A) => Effect.andThen(Effect.yieldNow, Effect.sync(f));
  const storage: Storage & {
    readonly boxes: () => Array<Box>;
    readonly heldSpec: () => string | undefined;
    readonly next: (job: R.Job | undefined, spec: string | undefined) => void;
    readonly jobNow: () => R.Job;
  } = {
    job: op(() => job),
    spec: op(() => held),
    forgetSpec: op(() => {
      held = undefined;
    }),
    box: op(() => box),
    putBox: (b) =>
      op(() => {
        box = b;
      }),
    transaction: (effect) =>
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          const saved = [box, held] as const;
          return effect.pipe(
            Effect.onError(() =>
              Effect.sync(() => {
                [box, held] = saved;
              }),
            ),
          );
        }),
      ),
    boxes: () => (box === undefined ? [] : [box]),
    heldSpec: () => held,
    /** The machine moved on: another attempt, with a spec of its own. */
    jobNow: () => job as R.Job,
    next: (j: R.Job | undefined, s: string | undefined) => {
      job = j;
      held = s;
    },
  };
  return storage;
};
