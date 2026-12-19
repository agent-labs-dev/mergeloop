// The runner's object as the outside reaches it: every call from outside becomes one of the
// machine's events (`runner.ts`) or is dropped, and every command the machine owes is run on one
// port, its answer becoming the next event (`RunnerObject.ts`). The mailbox runs here, so a part's
// store runs in this object's instance, which made its reservation.
//
// Every call is judged against the attempt and run it names, in the transaction that takes it,
// with the machine's event when it makes one: a call for an attempt or run that moved on changes
// nothing and runs no port. One exception, by the slots' design (§8): `reconcile` and `destroy`
// stop the attempt's containers without the record, before reading it, so a runner whose storage
// is broken still stops what it runs. `confirm` only reads.

import type { Price } from "@mergeloop/core";
import type { Custody, Gate, Rows } from "@mergeloop/gate";
import {
  type Admission,
  type Answered,
  capsSpent,
  type Kept,
  type ProxyEvent,
  rules,
  type Unit,
} from "@mergeloop/proxy";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as C from "./custody.ts";
import * as D from "./delivered.ts";
import * as G from "./grants.ts";
import * as J from "./job.ts";
import * as Mailbox from "./mailbox.ts";
import * as Meter from "./meter.ts";
import * as P from "./proxyToken.ts";
import * as PM from "./publisherMailbox.ts";
import * as PS from "./publisherSpec.ts";
import * as O from "./RunnerObject.ts";
import * as R from "./runner.ts";
import * as S from "./sender.ts";
import { reached } from "./time.ts";

/**
 * What a port says of what it was asked: it did it, it did not, or nothing is known of it, as when
 * its call failed or timed out and the act may still land. Every port that acts answers so; the
 * world reads each answer in one place (`heard`), and never reads `Unknown` as either.
 */
export type Answer<D = undefined, N = never> =
  | { readonly _tag: "Did"; readonly value: D }
  | { readonly _tag: "DidNot"; readonly value: N }
  | { readonly _tag: "Unknown" };
export const Did = <D = undefined>(value?: D): Answer<D, never> =>
  ({ _tag: "Did", value }) as Answer<D, never>;
export const DidNot = <N = undefined>(value?: N): Answer<never, N> =>
  ({ _tag: "DidNot", value }) as Answer<never, N>;
export const Unknown: Answer<never, never> = { _tag: "Unknown" };

/** The containers of the job's attempts, each run told apart by its attempt and run. */
export interface Containers {
  /**
   * Starts the run, with its inactivity timer set at once. Did not: the platform refused it
   * before it ran (no instance, rate limited), the machine's "not started".
   */
  readonly start: (
    c: Extract<R.Command, { _tag: "StartContainer" }>,
  ) => Effect.Effect<Answer<undefined, undefined>>;
  readonly stop: (attempt: number, run: number) => Effect.Effect<Answer>;
  /**
   * Whether the run runs. Given a timeout, a run found running gets its inactivity timer again;
   * without one, nothing is touched.
   */
  readonly status: (
    attempt: number,
    run: number,
    inactivityTimeoutMs?: number,
  ) => Effect.Effect<Answer<boolean>>;
  /**
   * Destroys the run, and any start of it still in flight: once it did, that run never comes up.
   * Touches no other run, of this attempt or any other.
   */
  readonly destroy: (attempt: number, run: number) => Effect.Effect<Answer<undefined, undefined>>;
  /**
   * Destroys every run of the attempt, and any start of it in flight: the slots' word, once the
   * attempt's lease is past its ceiling, that nothing of it may run again. Never asked by the
   * machine, whose destroys each name a run.
   */
  readonly destroyAttempt: (attempt: number) => Effect.Effect<Answer<undefined, undefined>>;
}

/** The job slots, as the runner's lease is kept there. Did not acquire: they are full. */
export interface Slots {
  readonly acquire: (
    attempt: number,
    acceptedAt: number,
  ) => Effect.Effect<Answer<undefined, undefined>>;
  /** Its lease freed, with the stamp its acquire carried. */
  readonly release: (attempt: number, acceptedAt: number) => Effect.Effect<Answer>;
}

/** GitHub, each call made with `token`, its stretch's, from custody (`C.Stretch`). */
export interface GitHub {
  /** GitHub's record of the PR. */
  readonly readPr: (request: J.Request, token: string) => Effect.Effect<Answer<J.Pr>>;
  /** Moves the branch under the intent; did not: GitHub refused. Unknown: it may still land. */
  readonly updateBranch: (
    intent: R.Intent,
    token: string,
  ) => Effect.Effect<Answer<undefined, undefined>>;
  /** The ref's commit. */
  readonly branchSha: (ref: string, token: string) => Effect.Effect<Answer<string>>;
}

/**
 * A token minted. `refused`: one the runner will not use (GitHub granted other than was asked,
 * or gave no expiry of its form), which custody owes a revoke all the same.
 */
export type Minted = Custody.Token & { readonly refused?: true };

/**
 * The tokens a run's windows and the record's stretches need, minted as each begins, and revoked
 * as custody owes: GitHub's installation tokens, each scoped to the job's repository, with the
 * permission `C.permissionsOf` gives its need.
 */
export interface Credentials {
  /** Mints one token for `need`; did not: GitHub refused, and nothing was minted. */
  readonly mint: (need: C.Need) => Effect.Effect<Answer<Minted, undefined>>;
  /** Revokes a token; did: GitHub no longer takes it, revoked now or before. */
  readonly revoke: (token: string) => Effect.Effect<Answer>;
}

export interface Ports<B extends Mailbox.Body = Mailbox.Body> {
  readonly containers: Containers;
  readonly slots: Slots;
  readonly github: GitHub;
  readonly credentials: Credentials;
  /**
   * Sends the message that an attempt's result is told (`sender.ts`): did, it is sent; did not,
   * the send failed. That the requester took the result is its ack alone.
   */
  readonly deliver: (message: S.Message) => Effect.Effect<Answer<undefined, undefined>>;
  /** The spec the JobBox run of `job` fetches, its agent calling the model proxy with `token`. */
  readonly specOf: (job: R.Job, token: string | null) => string;
  /** The job's files at done, checked: its output, or why they are refused. */
  readonly check: (job: R.Job, parts: ReadonlyArray<Mailbox.Part>) => Effect.Effect<R.Result>;
  /**
   * The JobBox's files at done, as stored, decoded by the same check, for the delivery: what the
   * program handed back; none when they do not read as accepted. Each file whole, its parts in
   * order; the bundle only as there, as the check reads it. Pure: it runs in the delivery's
   * transaction.
   */
  readonly handed: (job: R.Job, files: D.Files) => D.Handed | null;
  readonly parts: Mailbox.Parts<B>;
}

/**
 * The object's storage: the runner's, the mailbox's, and the spec it keeps for the JobBox. Its
 * purge deletes, with the record, the box and the parts of that attempt and every earlier one.
 */
export interface Storage extends O.Storage, Omit<Mailbox.Storage, "job" | "transaction"> {
  readonly putSpec: (spec: string) => Effect.Effect<void>;
  /** The custody of the runs' tokens, beside the record: written only by the world. */
  readonly custody: Effect.Effect<C.Ledger | undefined>;
  readonly putCustody: (ledger: C.Ledger) => Effect.Effect<void>;
  /** The attempt's token for the model proxy, beside the record: written only by the world. */
  readonly proxy: Effect.Effect<P.Held | undefined>;
  readonly putProxy: (held: P.Held | undefined) => Effect.Effect<void>;
  /** The attempt's budgets on what the gate lets through, beside the record. */
  readonly budget: Effect.Effect<G.Spent | undefined>;
  readonly putBudget: (spent: G.Spent | undefined) => Effect.Effect<void>;
  /** The model proxy's job record of the attempt, beside the record: written only by its calls. */
  readonly meter: Effect.Effect<Meter.Row | undefined>;
  readonly putMeter: (row: Meter.Row | undefined) => Effect.Effect<void>;
}

/** What the slots ask a runner about: one lease of one attempt. */
export interface Lease {
  readonly key: string;
  readonly attempt: number;
  readonly ceiling: number;
}

/**
 * A JSON value as text with every object's keys in order, at every depth: one text per value. It
 * recurses on depth: given a request, read back from text nesting no deeper than
 * `J.REQUEST_MAX_DEPTH`.
 */
export const canonical = (value: J.Json): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
};

/**
 * The request's digest: the whole request, a review's or an answer's parameters with it, hashed
 * as canonical JSON. A request is the JSON text it was decoded from, read back, so its digest is
 * the same once stored and read back; two requests have one digest only if every field of them is
 * the same.
 */
export const digestOf = (r: J.Request) =>
  Effect.promise(async () => {
    const bytes = new TextEncoder().encode(canonical(r));
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });

/** A start given anything but a request: refused before the record sees it. */
export class InvalidRequest extends Data.TaggedError("InvalidRequest")<{
  readonly reason: string;
}> {}

/**
 * How long a port's call is waited for: past it, its answer is `Unknown`, and what it did may
 * still land. So no port, however slow, holds the drain, nor the machine's deadlines behind it,
 * longer than this; well inside `R.CONFIRM_MS`, so an update unanswered is one the confirmation's
 * reads already allow for.
 */
export const PORT_MS = 60_000;

/** A port's answer, or `Unknown` once it has taken `PORT_MS`. */
const asked = <D, N>(call: Effect.Effect<Answer<D, N>>): Effect.Effect<Answer<D, N>> =>
  Effect.map(Effect.timeoutOption(call, PORT_MS), (a) => (a._tag === "Some" ? a.value : Unknown));

/** A port's call whose answer is not known: the command stays owed, to be tried again. */
/**
 * A part the JobBox's done names is not stored, while its record is: the rows are not as they were
 * written. Never a delivery with a file left out, nor none, which would read as not yet told: the
 * caller is told it failed, and may ask again.
 */
export class DeliveryUnreadable extends Data.TaggedError("DeliveryUnreadable")<{
  readonly part: string;
}> {}

export class Unanswered extends Data.TaggedError("Unanswered")<{ readonly command: string }> {}

/**
 * Each answer, read: what it did, or did not, as the machine's event; and `Unknown`, never read as
 * either, unless the machine has an event of its own for it, fails the command, which stays owed
 * and is tried again on its schedule while still the job's. A "did not" with no event is not done:
 * tried again too.
 */
const heard = <D, N>(
  c: O.Action,
  answer: Answer<D, N>,
  on: {
    readonly did: (d: D) => R.Event | undefined;
    readonly didNot?: (n: N) => R.Event | undefined;
    readonly unknown?: () => R.Event;
  },
): Effect.Effect<R.Event | undefined, Unanswered> => {
  if (answer._tag === "Did") return Effect.succeed(on.did(answer.value));
  if (answer._tag === "DidNot" && on.didNot !== undefined)
    return Effect.succeed(on.didNot(answer.value));
  if (answer._tag === "Unknown" && on.unknown !== undefined) return Effect.succeed(on.unknown());
  return Effect.fail(new Unanswered({ command: c._tag }));
};

/** What done is answered when the machine no longer waits on the run: its time is past. */
const PAST = Mailbox.PAST;

/** The ledger as stored, or none yet. */
const ledgerOf = (storage: Storage) => Effect.map(storage.custody, (l) => l ?? C.EMPTY);

/**
 * The tokens of the run `c` starts, in custody before it starts: each credential minted in turn,
 * and written in one transaction, only while the record still owes this start, before the next is
 * asked for. True once the run's custody has begun, this time or an earlier one; false when the
 * start must not go ahead, and what it minted is then owed a revoke. A mint not answered in
 * `PORT_MS` is let go of: when it answers, its token is written owed a revoke. Every write is a
 * `commit`, which owes the revoke and arms the alarm in the same transaction.
 */
const inCustody = <B extends Mailbox.Body>(
  ports: Ports<B>,
  storage: Storage,
  commit: O.Commit,
  c: Extract<R.Command, { _tag: "StartContainer" }>,
  found: R.Job,
) =>
  Effect.gen(function* () {
    const of = { attempt: c.attempt, run: c.run };
    const giveUp = commit((now) =>
      Effect.flatMap(ledgerOf(storage), (l) => storage.putCustody(C.abandoned(l, of, now))),
    );
    for (const credential of C.needs(found, c)) {
      const ledger = yield* commit(() => ledgerOf(storage));
      if (C.has(ledger, of)) return true;
      // A re-issue after an eviction mints only what was not yet written.
      if (C.pendingOf(ledger, of)[credential] !== undefined) continue;
      const minting = yield* Effect.forkDetach(ports.credentials.mint(credential));
      const answer = yield* Effect.timeoutOption(Fiber.join(minting), PORT_MS);
      if (answer._tag === "None") {
        yield* Effect.forkDetach(
          Effect.flatMap(Fiber.join(minting), (a) =>
            a._tag === "Did"
              ? commit((now) =>
                  Effect.flatMap(ledgerOf(storage), (l) =>
                    storage.putCustody(C.owe(l, tokenOf(a.value), now)),
                  ),
                )
              : Effect.void,
          ),
        );
        yield* giveUp;
        return false;
      }
      if (answer.value._tag !== "Did") {
        yield* giveUp;
        return false;
      }
      const token = answer.value.value;
      if (token.refused === true) {
        yield* commit((now) =>
          Effect.flatMap(ledgerOf(storage), (l) =>
            storage.putCustody(C.owe(l, tokenOf(token), now)),
          ),
        );
        yield* giveUp;
        return false;
      }
      const kept = yield* commit((now) =>
        Effect.gen(function* () {
          const job = yield* storage.job;
          const l = C.minted(yield* ledgerOf(storage), of, credential, token);
          // The record may have moved on while the mint ran: then what it minted is only owed.
          const current = job !== undefined && R.current(job, c, now);
          yield* storage.putCustody(current ? l : C.abandoned(l, of, now));
          return current;
        }),
      );
      if (!kept) return false;
    }
    return yield* commit((now) =>
      Effect.gen(function* () {
        const job = yield* storage.job;
        const l = yield* ledgerOf(storage);
        if (C.has(l, of)) return true;
        if (job === undefined || !R.current(job, c, now)) {
          yield* storage.putCustody(C.abandoned(l, of, now));
          return false;
        }
        try {
          yield* storage.putCustody(C.started(l, job, c, now));
          return true;
        } catch {
          // A token custody cannot take, as one that expires before its window closes.
          yield* storage.putCustody(C.abandoned(l, of, now));
          return false;
        }
      }),
    );
  });

/** A minted token as custody keeps it: its text and expiry alone. */
const tokenOf = (m: Minted): Custody.Token => ({ token: m.token, expiresAt: m.expiresAt });

/**
 * The token of the record's `stretch` for command `c`, while the record still owes `c` in that
 * stretch: the one custody holds while good, else one minted and written to custody before it is
 * used. One held that is no longer good is let go of, owed a revoke, in the same write. No token,
 * and no call, once the record no longer owes `c` in the stretch, before the mint or after it. A
 * token minted and not used (answered past `PORT_MS`, refused, not good, or no longer owed) is owed
 * a revoke at once; the call answers `Unknown` and is not made.
 */
const stretchToken = <B extends Mailbox.Body>(
  ports: Ports<B>,
  storage: Storage,
  commit: O.Commit,
  c: R.Command & { readonly attempt: number },
  stretch: C.Stretch,
): Effect.Effect<Answer<string, undefined>> =>
  Effect.gen(function* () {
    const attempt = c.attempt;
    /** Whether the record still owes `c` at `now`, in the stretch. */
    const owes = (job: R.Job | undefined, now: number) =>
      job !== undefined &&
      job.attempt === attempt &&
      R.current(job, c, now) &&
      C.stretchesOf(job).includes(stretch);
    const held = yield* commit((now) =>
      Effect.gen(function* () {
        if (!owes(yield* storage.job, now)) return null;
        const l = yield* ledgerOf(storage);
        const t = C.heldOf(l, attempt, stretch);
        if (t !== undefined && C.good(t, now)) return t.token;
        if (t !== undefined) yield* storage.putCustody(C.letGo(l, attempt, stretch, now));
        return undefined;
      }),
    );
    if (held === null) return Unknown;
    if (held !== undefined) return Did(held);
    const owed = (m: Minted) =>
      commit((now) =>
        Effect.flatMap(ledgerOf(storage), (l) => storage.putCustody(C.owe(l, tokenOf(m), now))),
      );
    const minting = yield* Effect.forkDetach(ports.credentials.mint(stretch));
    const answer = yield* Effect.timeoutOption(Fiber.join(minting), PORT_MS);
    if (answer._tag === "None") {
      yield* Effect.forkDetach(
        Effect.flatMap(Fiber.join(minting), (a) =>
          a._tag === "Did" ? owed(a.value) : Effect.void,
        ),
      );
      return Unknown;
    }
    if (answer.value._tag !== "Did") return Unknown;
    const minted = answer.value.value;
    if (minted.refused === true) {
      yield* owed(minted);
      return Unknown;
    }
    return yield* commit((now) =>
      Effect.gen(function* () {
        const l = yield* ledgerOf(storage);
        const token = tokenOf(minted);
        if (!owes(yield* storage.job, now) || !C.good(token, now)) {
          yield* storage.putCustody(C.owe(l, token, now));
          return Unknown;
        }
        // Another call held one meanwhile: that one is used, this one owed.
        const other = C.heldOf(l, attempt, stretch);
        if (other !== undefined && C.good(other, now)) {
          yield* storage.putCustody(C.owe(l, token, now));
          return Did(other.token);
        }
        yield* storage.putCustody(C.hold(l, attempt, stretch, token, now));
        return Did(minted.token);
      }),
    );
  });

/** How many times one revoke reads the ledger again for tokens owed since it last read it. */
const REVOKE_ROUNDS = 4;

/**
 * Revokes every token custody owes, every window but the live run's closed first: done once a read
 * of the ledger finds none owed that GitHub still takes. One not revoked leaves the command owed,
 * tried again on its schedule.
 */
const revokeOwed = <B extends Mailbox.Body>(ports: Ports<B>, storage: Storage, commit: O.Commit) =>
  Effect.gen(function* () {
    for (let round = 0; round < REVOKE_ROUNDS; round++) {
      const owed = yield* commit((now) =>
        Effect.gen(function* () {
          const l = C.ended(yield* ledgerOf(storage), C.liveOf(yield* storage.job, now), now);
          const owed = C.owed(l, now);
          // While it owes, this command reads the ledger again; once it finds none, a token owed
          // after owes another (`keep`).
          yield* storage.putCustody({ ...l, owing: owed.length > 0 });
          return owed;
        }),
      );
      if (owed.length === 0) return true;
      for (const token of owed) {
        const answer = yield* asked(ports.credentials.revoke(token));
        if (answer._tag !== "Did") {
          // Owed still: this command is tried again, so no other is owed for it.
          yield* commit(() =>
            Effect.flatMap(ledgerOf(storage), (l) => storage.putCustody({ ...l, owing: true })),
          );
          return false;
        }
        yield* commit(() =>
          Effect.flatMap(ledgerOf(storage), (l) => storage.putCustody(C.revoked(l, token))),
        );
      }
    }
    return false;
  });

/**
 * The custody rule, kept in every transaction: a token the live run does not hold in an open
 * window owes a `Revoke`, owed in the same transaction unless one owed already reads the ledger
 * after this, which the commit then arms the alarm for.
 */
const keep = (storage: Storage, now: number) =>
  Effect.gen(function* () {
    const l = yield* storage.custody;
    if (l === undefined || l.owing) return;
    const job = yield* storage.job;
    if (!C.owes(l, C.liveOf(job, now), now)) return;
    yield* storage.owe([{ _tag: "Revoke", attempt: job?.attempt ?? 0 }], now);
    yield* storage.putCustody({ ...l, owing: true });
  });
/** A Publisher's call through its mailbox. */
export type PublisherCall =
  | { readonly _tag: "spec" }
  | { readonly _tag: "fetched" }
  | { readonly _tag: "report"; readonly report: R.PrepareReport | R.PublishReport }
  | { readonly _tag: "part"; readonly index: number }
  | { readonly _tag: "done" };

/** What a Publisher's call is answered: its spec, its part, taken, or why not. */
export type PublisherAnswer =
  | { readonly _tag: "Spec"; readonly body: string }
  | { readonly _tag: "Part"; readonly key: Mailbox.PartKey; readonly part: Mailbox.Part }
  | { readonly _tag: "Taken" }
  | PM.Refusal;

/**
 * The bundle the attempt's JobBox handed back at done, as the done it was answered recorded it, in
 * the order uploaded; none for another attempt's box, or a box with no done.
 */
export const bundleParts = (box: Mailbox.Box | undefined, attempt: number) => {
  if (box === undefined || box.attempt !== attempt) return [];
  const done = Mailbox.storedAnswer(box, box);
  return done?._tag === "Done" ? PS.bundleOf(done.parts) : [];
};

/**
 * How many of the attempt's model calls are in flight now as the proxy's rules count them (a call
 * past its lease is not), read and changing nothing; none for a job never granted the proxy.
 */
const inFlight = (storage: Storage, attempt: number, at: number) =>
  Effect.map(
    storage.meter,
    (row) => [...Meter.keptFor(row, attempt).leases.values()].filter((until) => at < until).length,
  );

/** What a requester asking for an attempt is told (`result`). */
export type Told =
  | { readonly _tag: "Delivered"; readonly delivered: D.Delivered }
  | { readonly _tag: "Gone" }
  | { readonly _tag: "None" };
const GONE: Told = { _tag: "Gone" };
const NONE: Told = { _tag: "None" };

/** Runs each command on its port; what it learned, as the machine's event. */
export const world = <B extends Mailbox.Body>(ports: Ports<B>, storage: Storage): O.World => ({
  keep: (now) => keep(storage, now),
  // The calls in flight as the step reads, in its transaction: one admitted before it is counted,
  // and none after it, once the step has left the run (`P.accessOf`).
  facts: (job, now) =>
    Effect.map(inFlight(storage, job.attempt, now), (n) => ({ attempt: job.attempt, inFlight: n })),
  run: (c, record, commit) =>
    Effect.gen(function* (): Effect.fn.Return<R.Event | undefined, Unanswered> {
      const { attempt } = c;
      // A read of the PR, or a start, is current only while the job has a record.
      const job = Effect.suspend(() =>
        record === undefined ? Effect.die(`${c._tag} with no record`) : Effect.succeed(record),
      );
      const none = () => undefined;
      switch (c._tag) {
        case "AcquireLease":
          return yield* heard(c, yield* asked(ports.slots.acquire(attempt, c.acceptedAt)), {
            did: () => ({ _tag: "LeaseAcquired", attempt }),
            didNot: () => ({ _tag: "AtCapacity", attempt }),
          });
        case "ReleaseLease":
          return yield* heard(c, yield* asked(ports.slots.release(attempt, c.acceptedAt)), {
            did: none,
          });
        case "ReadPr": {
          // GitHub not answering is the machine's own event: the start is refused for now. No
          // token for the read is GitHub not answering too.
          const token = yield* stretchToken(ports, storage, commit, c, "pr");
          const read =
            token._tag === "Did"
              ? yield* asked(ports.github.readPr((yield* job).request, token.value))
              : Unknown;
          return yield* heard(c, read, {
            did: (pr) => ({ _tag: "PrRead", attempt, pr }),
            unknown: () => ({ _tag: "GitHubUnavailable", attempt }),
          });
        }
        case "StartContainer": {
          const record = yield* job;
          // A preparing Publisher with no spec to be given (a stack layer's rebase) is never
          // started, so nothing is minted for it: neither token, nor its window to create objects.
          if (
            c.container === "publisher" &&
            record.phase._tag === "Preparing" &&
            PS.preparingSpecOf(record)._tag === "Refused"
          )
            return { _tag: "NotStarted", attempt, run: c.run };
          // No container starts before its run's tokens are in custody: a failed mint is a start
          // that did not happen.
          if (!(yield* inCustody(ports, storage, commit, c, record)))
            return { _tag: "NotStarted", attempt, run: c.run };
          return yield* heard(c, yield* asked(ports.containers.start(c)), {
            did: () => ({ _tag: "ContainerStarted", attempt, run: c.run }),
            didNot: () => ({ _tag: "NotStarted", attempt, run: c.run }),
          });
        }
        case "DestroyRuns":
          return yield* heard(c, yield* asked(ports.containers.destroy(attempt, c.run)), {
            did: () => ({ _tag: "RunsDestroyed", attempt, run: c.run }),
          });
        case "StopContainer":
          return yield* heard(c, yield* asked(ports.containers.stop(attempt, c.run)), {
            did: none,
          });
        case "CheckContainer":
          return yield* heard(
            c,
            yield* asked(ports.containers.status(attempt, c.run, c.inactivityTimeoutMs)),
            {
              did: (running) => ({
                _tag: "ContainerStatus",
                attempt,
                run: c.run,
                check: c.check,
                running,
              }),
            },
          );
        case "UpdateBranch": {
          const token = yield* stretchToken(ports, storage, commit, c, "move");
          const moved =
            token._tag === "Did"
              ? yield* asked(ports.github.updateBranch(c.intent, token.value))
              : Unknown;
          return yield* heard(c, moved, {
            did: () => ({ _tag: "BranchUpdated", attempt, update: c.update }),
            didNot: () => ({ _tag: "BranchUpdateFailed", attempt, update: c.update }),
          });
        }
        case "ReadBranch": {
          const token = yield* stretchToken(ports, storage, commit, c, "branch");
          const read =
            token._tag === "Did"
              ? yield* asked(ports.github.branchSha(c.ref, token.value))
              : Unknown;
          return yield* heard(c, read, {
            did: (sha) => ({ _tag: "BranchRead", attempt, read: c.read, sha }),
          });
        }
        case "Revoke":
          // The proxy's token is the object's own, taken nowhere else: let go first, whatever
          // GitHub answers of the rest.
          yield* commit(() =>
            Effect.gen(function* () {
              const job = yield* storage.job;
              yield* storage.putProxy(P.revoked(yield* storage.proxy, job));
            }),
          );
          if (!(yield* revokeOwed(ports, storage, commit)))
            return yield* Effect.fail(new Unanswered({ command: c._tag }));
          return undefined;
        case "Deliver":
          return yield* heard(c, yield* asked(ports.deliver(S.messageOf(yield* job))), {
            did: none,
            didNot: () => ({ _tag: "DeliveryFailed", attempt }),
          });
        case "Purge":
          return yield* Effect.die("the object purges itself");
      }
    }),
  // A JobBox's spec is stored as its start is recorded, while that run has not been served it,
  // with the attempt's token for the model proxy, minted first if the attempt has none.
  record: (c, job) =>
    Effect.gen(function* () {
      if (c._tag !== "StartContainer" || c.container !== "jobbox") return;
      const box = yield* storage.box;
      const served = box?.attempt === c.attempt && box.run === c.run && box.specServed;
      if (served) return;
      let token: string | null = null;
      if (P.granted(job)) {
        const held = P.heldFor(yield* storage.proxy, c.attempt);
        yield* storage.putProxy(held);
        token = held.token;
      }
      yield* storage.putSpec(ports.specOf(job, token));
    }),
});

export const make = <B extends Mailbox.Body = Mailbox.Body>(
  storage: Storage,
  alarm: O.Alarm,
  ports: Ports<B>,
  machine = O.MACHINE,
) =>
  Effect.gen(function* () {
    const object = yield* O.serve(storage, alarm, world(ports, storage), machine);
    /** The checks of a run's files this instance began, by attempt and run, with their answer. */
    const checking = new Map<string, Deferred.Deferred<Mailbox.Answer>>();
    // The mailbox reads the record inside its own transactions.
    const mailbox = yield* Mailbox.make(storage, ports.parts);

    /**
     * Whether the attempt's containers are stopped, from the record alone, in one transaction:
     * stopped only when no record of that attempt is left, or its phase is one no container of it
     * can be in, past the stop the machine confirmed before it left the last. Touches nothing.
     */
    const confirm = (lease: Lease) =>
      Effect.map(object.job, (job) =>
        job === undefined || job.attempt !== lease.attempt || !R.containersMay(job)
          ? ("stopped" as const)
          : ("running" as const),
      );

    const now = Effect.clockWith((c) => c.currentTimeMillis);
    /**
     * `f` on the attempt's proxy record, in the transaction it reads: none for another attempt or a
     * job never granted the proxy, and a write only when `f` changed the record.
     */
    const withMeter = <A>(
      job: R.Job | undefined,
      attempt: number,
      f: (r: ReturnType<typeof rules>, kept: Kept) => A,
    ) =>
      Effect.gen(function* () {
        if (job?.attempt !== attempt || !P.granted(job)) return undefined;
        const kept = Meter.keptFor(yield* storage.meter, attempt);
        // As text before `f` runs: the record's own arrays and maps change in place.
        const before = JSON.stringify(Meter.rowOf(attempt, kept));
        const out = f(rules(kept), kept);
        const after = Meter.rowOf(attempt, kept);
        if (JSON.stringify(after) !== before) yield* storage.putMeter(after);
        return { out, kept };
      });
    /** `metered`, in the caller's transaction. */
    const meteredIn = (job: R.Job | undefined, attempt: number) =>
      Effect.gen(function* () {
        if (job === undefined || !Meter.ended(job)) return undefined;
        const done = yield* withMeter(job, attempt, (r) => r.close());
        return done === undefined ? undefined : Meter.meteredOf(job, done.kept);
      });
    const onMeter = (caller: Mailbox.Caller, f: (r: ReturnType<typeof rules>) => void) =>
      storage.transaction(
        Effect.flatMap(storage.job, (job) => Effect.asVoid(withMeter(job, caller.attempt, f))),
      );

    /**
     * The delivery of `attempt`, in the caller's transaction, once the machine tells its result
     * (`Meter.ended`): the record's result, what the JobBox handed back at done (`handed`, none
     * when no JobBox said done) and what the proxy's record metered, all read in that one
     * transaction. None before then, or for another attempt than the record's; a failure when a
     * part its done names is not stored.
     */
    const deliveryIn = (attempt: number) =>
      Effect.gen(function* () {
        const job = yield* storage.job;
        if (job?.attempt !== attempt || !Meter.ended(job) || !("result" in job.phase))
          return undefined;
        // The JobBox's done, by the run that said it: its parts' keys are that run's.
        const box = yield* storage.box;
        const done = box?.attempt === attempt ? Mailbox.storedAnswer(box, box) : undefined;
        let handed: D.Handed | null = null;
        if (box !== undefined && done?._tag === "Done") {
          const keyOf = (p: Mailbox.Part) => ({ attempt, run: box.run, name: p.name, seq: p.seq });
          const read = yield* D.filesOf(done.parts, (p) => ports.parts.read(keyOf(p)));
          if (read._tag === "Unreadable")
            return yield* new DeliveryUnreadable({ part: Mailbox.partKey(keyOf(read.part)) });
          handed = ports.handed(job, read.files);
        }
        return D.deliveredOf(job, job.phase.result, handed, yield* meteredIn(job, attempt));
      });

    return {
      /**
       * A requester's start, decoded first: anything but a request, exactly, is refused before the
       * record sees it.
       */
      start: (input: unknown) =>
        Effect.gen(function* () {
          const decoded = J.decodeRequest(input);
          if (decoded._tag === "Invalid")
            return yield* Effect.fail(new InvalidRequest({ reason: decoded.reason }));
          return yield* object.start(decoded.request, yield* digestOf(decoded.request));
        }),
      cancel: (digest: string) => object.event({ _tag: "Cancel", digest }),
      ack: (attempt: number) => object.event({ _tag: "Ack", attempt }),
      /** The platform's word, after a start of the run answered, that its container never ran. */
      startRefused: (attempt: number, run: number) =>
        object.event({ _tag: "StartRefused", attempt, run }),
      /** The record as it is stored. */
      job: object.job,
      /** The job's state, and the digest of the request it holds, for whoever asked for it. */
      status: Effect.map(object.job, (job) =>
        job === undefined
          ? undefined
          : { attempt: job.attempt, digest: job.digest, state: R.stateOf(job) },
      ),
      /**
       * The Publisher has its spec: taken only while a Publisher's phase runs, so it can never
       * stand for the JobBox's, which only the mailbox serves.
       */
      publisherFetched: (attempt: number, run: number) =>
        object.event({ _tag: "PublisherFetched", attempt, run }),
      /** The Publisher's reports, each about the attempt and run it was started as. */
      prepared: (attempt: number, run: number, report: R.PrepareReport) =>
        object.event({ _tag: "Prepared", attempt, run, report }),
      published: (attempt: number, run: number, report: R.PublishReport) =>
        object.event({ _tag: "Published", attempt, run, report }),
      /**
       * A Publisher's call through its mailbox, judged and done in one transaction at its time
       * against the record alone (`publisherMailbox.ts`). Else refused with why, and nothing is
       * changed. Only a report owes the machine anything, the stop of the Publisher that sent it:
       * that runs after its answer, not waited on. Fetched only marks the phase fetched, and the
       * rest change nothing: none asks for a drain, and what custody's rule owes in their
       * transaction, the alarm their commit set runs.
       */
      publisher: (caller: Mailbox.Caller, phase: Rows.Phase | undefined, call: PublisherCall) => {
        let reported = false;
        return Effect.tap(
          object.transact((step, now) =>
            Effect.gen(function* (): Effect.fn.Return<PublisherAnswer> {
              const job = yield* storage.job;
              const judged = PM.judge(job, caller, phase, call._tag, now);
              if (judged._tag === "Refused" || job === undefined) return judged as PM.Refusal;
              let answer: PublisherAnswer = { _tag: "Taken" };
              switch (call._tag) {
                case "spec": {
                  const written =
                    judged.phase === "Preparing"
                      ? PS.preparingSpecOf(job)
                      : PS.publishingSpecOf(job, bundleParts(yield* storage.box, job.attempt));
                  if (written._tag === "Refused")
                    return { _tag: "Refused", status: 409, reason: written.reason };
                  answer = { _tag: "Spec", body: written.text };
                  break;
                }
                case "fetched":
                  yield* step({ _tag: "PublisherFetched", ...caller });
                  break;
                case "report":
                  reported = true;
                  yield* step(
                    judged.phase === "Preparing"
                      ? { _tag: "Prepared", ...caller, report: call.report as R.PrepareReport }
                      : { _tag: "Published", ...caller, report: call.report as R.PublishReport },
                  );
                  break;
                case "part": {
                  const box = yield* storage.box;
                  const part = bundleParts(box, job.attempt)[call.index];
                  if (box === undefined || part === undefined)
                    return { _tag: "Refused", status: 404, reason: "no such part" };
                  answer = {
                    _tag: "Part",
                    key: { attempt: job.attempt, run: box.run, name: part.name, seq: part.seq },
                    part,
                  };
                  break;
                }
                case "done":
                  break;
              }
              return answer;
            }),
          ),
          () => (reported ? object.drainLater : Effect.void),
        );
      },
      /**
       * Whether a Publisher's call would be taken now, judged as `publisher` judges it, changing
       * nothing: asked before a report's body is read, so no body is read for a call refused.
       */
      publisherMay: (caller: Mailbox.Caller, phase: Rows.Phase | undefined, call: PM.Call) =>
        object.transact((_step, now) =>
          Effect.gen(function* () {
            const judged = PM.judge(yield* storage.job, caller, phase, call, now);
            return judged._tag === "Refused" ? judged : undefined;
          }),
        ),
      /**
       * The JobBox's mailbox, called as the run the platform bound to its intercept. The spec:
       * served, marked served, and the machine's event, in one commit.
       */
      spec: (caller: Mailbox.Caller) =>
        object.within((step, now) =>
          Effect.tap(mailbox.specIn(caller, now), (a) =>
            a._tag === "Spec" ? step(a.event) : Effect.void,
          ),
        ),
      upload: mailbox.upload,
      /**
       * The gate's grant for one request of the run the platform bound to the container's
       * intercept: that run's custody step, and the attempt's budget of external requests, in one
       * transaction of the record, at its time. It asks no port and waits on nothing: what the gate
       * does with it follows at once.
       */
      grant: (caller: Mailbox.Caller, decision: Gate.Decision, external: boolean) =>
        object.transact((_step, now) =>
          Effect.gen(function* () {
            const job = yield* storage.job;
            const ledger = (yield* storage.custody) ?? C.EMPTY;
            const spent = G.spentOf(yield* storage.budget, caller.attempt);
            const g = G.grant(
              ledger,
              spent,
              caller,
              C.isLive(job, caller, now),
              decision,
              external,
              now,
            );
            if (g.ledger !== ledger) yield* storage.putCustody(g.ledger);
            if (g.spent !== spent) yield* storage.putBudget(g.spent);
            return g.grant;
          }),
        ),
      /**
       * A lease of `bytes` of the attempt's response bytes: false once its budget is spent, and for
       * a caller that is not the live run, which changes nothing.
       */
      responseBytes: (caller: Mailbox.Caller, bytes: number) =>
        object.transact((_step, now) =>
          Effect.gen(function* () {
            if (!C.isLive(yield* storage.job, caller, now)) return false;
            const l = G.lease(G.spentOf(yield* storage.budget, caller.attempt), bytes);
            if (l.ok) yield* storage.putBudget(l.spent);
            return l.ok;
          }),
        ),
      /**
       * A denial of the attempt's recorded: false once its budget of denials is spent, and for a
       * caller that is not the live run, which changes nothing.
       */
      denied: (caller: Mailbox.Caller, denial: Gate.Denial) =>
        object.transact((_step, now) =>
          Effect.gen(function* () {
            if (!C.isLive(yield* storage.job, caller, now)) return false;
            const d = G.denied(G.spentOf(yield* storage.budget, caller.attempt), denial);
            if (d.ok) yield* storage.putBudget(d.spent);
            return d.ok;
          }),
        ),
      /**
       * What the model proxy reads of the job for a call from the run the platform bound to its
       * intercept: the attempt's token, and whether that run may call, until when, with which
       * model, and whether its caps are spent, as its proxy record says (`capsSpent`). Read in one
       * transaction, at its time.
       */
      access: (caller: Mailbox.Caller) =>
        storage.transaction(
          Effect.gen(function* () {
            const job = yield* storage.job;
            const held = yield* storage.proxy;
            const access = P.accessOf(job, held, caller, yield* now);
            if (access === undefined || job === undefined) return access;
            // A record that cannot be read says nothing: the call is refused by its admission.
            const row = yield* storage.meter;
            let spent: ReturnType<typeof capsSpent> | undefined;
            try {
              spent = capsSpent(Meter.keptFor(row, caller.attempt));
            } catch {
              spent = undefined;
            }
            return spent === undefined ? access : { ...access, spent };
          }),
        ),
      /**
       * The model proxy's job record for a call from `caller`, kept beside the record: each call
       * one transaction, run by the proxy's own rules, about the record's attempt only. Who may
       * call is `access`, read in the same transaction.
       */
      meter: {
        /** Judged by the object's own clock, as `access` is: never by a time its caller hands it. */
        admit: (
          caller: Mailbox.Caller,
          route: "generation" | "count",
          unit: Unit,
          amount: number,
          ticket?: number,
        ) =>
          storage.transaction(
            Effect.gen(function* (): Effect.fn.Return<Admission> {
              const job = yield* storage.job;
              const at = yield* now;
              const access = P.accessOf(job, yield* storage.proxy, caller, at);
              const done = yield* withMeter(job, caller.attempt, (r) =>
                r.admit(access, route, unit, amount, at, ticket),
              );
              return done?.out ?? { _tag: "Ended" };
            }),
          ),
        withdraw: (caller: Mailbox.Caller, ticket: number) =>
          onMeter(caller, (r) => r.withdraw(ticket)),
        settle: (caller: Mailbox.Caller, id: number, amount: number, usage?: Price.Usage) =>
          onMeter(caller, (r) => r.settle(id, amount, usage)),
        cut: (caller: Mailbox.Caller, id: number) => onMeter(caller, (r) => r.cut(id)),
        answered: (caller: Mailbox.Caller, outcome: Answered) =>
          onMeter(caller, (r) => r.answered(outcome)),
        event: (caller: Mailbox.Caller, event: ProxyEvent) =>
          onMeter(caller, (r) => r.event(event)),
        /** Whether the caller's run has left `running`: its calls in flight are then aborted. */
        ended: (caller: Mailbox.Caller) =>
          storage.transaction(
            Effect.gen(function* () {
              const job = yield* storage.job;
              return P.accessOf(job, yield* storage.proxy, caller, yield* now)?.running !== true;
            }),
          ),
      },
      /**
       * What the attempt's result carries of the proxy's record, once the attempt has ended
       * (`Meter.ended`): every call still in flight cut, which spends what it reserved, and the
       * record closed, so what it says then stands, read again or not. None, changing nothing,
       * before then, for another attempt than the record's, or for a job never granted the proxy.
       */
      metered: (attempt: number) =>
        storage.transaction(Effect.flatMap(storage.job, (job) => meteredIn(job, attempt))),
      /** The delivery of `attempt` (`deliveryIn`), in a transaction of its own. */
      delivery: (attempt: number) => storage.transaction(deliveryIn(attempt)),
      /**
       * What a requester asking for `attempt` is told, read in one transaction with the delivery
       * it carries. The object is the asker's own: it is addressed by the key of the asker the
       * platform binds (`J.keyOf`), so another asker reaches another object, and is told what an
       * attempt never begun is told.
       * - `Delivered`: the delivery, once the machine tells the result (`deliveryIn`), whole.
       * - `Gone`: an attempt begun here of which no result is kept: its record purged, or replaced,
       *   or rolled back before it ran (at capacity, GitHub unavailable, or its acceptance gone
       *   stale), which never has a result. A requester takes each `Gone` alike: nothing is left
       *   to take. Told apart from one never begun by the last attempt's number alone, which a
       *   purge or a rollback keeps (`O.Storage.lastAttempt`); nothing of the job itself is kept.
       * - `None`: not yet told, or never begun here.
       */
      result: (attempt: number) =>
        storage.transaction(
          Effect.gen(function* () {
            const told = yield* deliveryIn(attempt);
            if (told !== undefined) return { _tag: "Delivered", delivered: told } as Told;
            const job = yield* storage.job;
            const last = yield* storage.lastAttempt;
            const begun = Number.isSafeInteger(attempt) && attempt >= 1 && attempt <= last;
            return begun && job?.attempt !== attempt ? GONE : NONE;
          }),
        ),
      /**
       * How many of the attempt's calls are in flight now as the rules count them (a call past its
       * lease is not), read and changing nothing: what a wait for them to settle reads before the
       * record is read for the result. None for another attempt than the record's.
       */
      metering: (attempt: number) =>
        storage.transaction(
          Effect.gen(function* () {
            const job = yield* storage.job;
            if (job?.attempt !== attempt) return undefined;
            return yield* inFlight(storage, attempt, yield* now);
          }),
        ),
      /**
       * Done: what it answers is what the machine recorded. Fixed and judged in one transaction,
       * at one time: only while the machine waits on this run's result are its files checked.
       * Their result is then the machine's event, and done is answered as the machine took it at
       * the time that transaction reads: refused, the run past its time, if it no longer waited.
       * A run's first answer, whatever it is, is stored, and is the answer for ever: every
       * transaction that would store one reads it first, and keeps it if one is there; the
       * mailbox's `doneIn` says which runs have one. Asked again, it is what done says.
       * One check of a run's files runs in an instance, and a done meanwhile is told its answer;
       * one evicted while its files were checked is checked again, while the machine still waits.
       */
      done: (caller: Mailbox.Caller) =>
        Effect.gen(function* () {
          const waits = (job: R.Job | undefined, now: number) =>
            job !== undefined &&
            job.attempt === caller.attempt &&
            Mailbox.jobboxRun(job, now)?.run === caller.run;
          /**
           * Stores `answer` as this run's, in a transaction that has read none stored: each that
           * would store one reads the box first, and an answer stored there stands, for ever. A
           * box purged meanwhile is left purged.
           */
          const keep = (answer: Mailbox.Answer) =>
            Effect.gen(function* () {
              const box = yield* storage.box;
              if (box !== undefined) yield* storage.putBox(Mailbox.withAnswer(box, caller, answer));
              return answer;
            });
          const fixed = yield* storage.transaction(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const held = yield* storage.box;
              // Asked again once answered: the answer, which `doneIn` gives.
              const answer = yield* mailbox.doneIn(caller, now);
              if (Mailbox.storedAnswer(held, caller) !== undefined || answer._tag !== "Done")
                return { answer, job: undefined };
              const job = yield* storage.job;
              if (waits(job, now)) return { answer, job };
              return { answer: yield* keep(PAST), job: undefined };
            }),
          );
          yield* mailbox.sweep;
          const { answer, job } = fixed;
          if (answer._tag !== "Done" || job === undefined) return answer;
          // The files of a run are checked once in an instance: a done meanwhile, or after, is
          // told that check's answer once it is stored. Only to save a second check: what is
          // stored decides the answer.
          const key = `${caller.attempt}/${caller.run}`;
          const running = checking.get(key);
          if (running !== undefined) return yield* Deferred.await(running);
          const told = Deferred.makeUnsafe<Mailbox.Answer>();
          checking.set(key, told);
          const said = yield* Effect.gen(function* () {
            const result = yield* ports.check(job, answer.parts);
            return yield* object.transact((step, now) =>
              Effect.gen(function* () {
                // An answer stored since this done read the box stands: nothing is stepped.
                const stored = Mailbox.storedAnswer(yield* storage.box, caller);
                if (stored !== undefined) return stored;
                // The machine takes it only while it waits on the run; past its time, the step
                // records the deadline instead. The answer is that, judged at the same time.
                const taken = waits(yield* storage.job, now);
                yield* step({ _tag: "Done", ...caller, result });
                return yield* keep(taken ? answer : PAST);
              }),
            );
          }).pipe(
            // Stored: a done that read the box before it was is told the same. Not stored: let
            // go, for a done asked again to check again.
            Effect.onExit((exit) =>
              Effect.andThen(
                Effect.sync(() => {
                  if (exit._tag === "Failure") checking.delete(key);
                }),
                Deferred.done(told, exit),
              ),
            ),
          );
          // What the answer owes runs after it is stored, not waited on: it stops the container
          // that asked, which must have its answer first.
          yield* object.drainLater;
          return said;
        }),
      confirm,
      /**
       * From the lease's ceiling, the instant the machine's own ceiling is reached, destroys the
       * attempt's containers first; then confirms.
       */
      reconcile: (lease: Lease) =>
        Effect.gen(function* () {
          if (reached(lease.ceiling, yield* now))
            yield* asked(ports.containers.destroyAttempt(lease.attempt));
          return yield* confirm(lease);
        }),
      /** Every run of the attempt destroyed; a failure when that is not known to be done. */
      destroy: (lease: Lease) =>
        Effect.flatMap(ports.containers.destroyAttempt(lease.attempt), (a) =>
          a._tag === "Did"
            ? Effect.void
            : Effect.fail(new Unanswered({ command: "destroyAttempt" })),
        ),
      draining: object.draining,
      /**
       * Waits until what the calls owed has run and no drain runs: a call is answered before what
       * it owes runs, so whoever reads the record after it waits here first.
       */
      settled: Effect.gen(function* () {
        while (yield* object.draining) yield* object.settled;
      }),
      alarm: object.alarm,
    };
  });
