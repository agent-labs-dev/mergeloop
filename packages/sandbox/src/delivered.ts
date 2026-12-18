// What the runner hands its requester once an attempt has ended, until it is acked: who the job is,
// the attempt and the request it ran, how the runner ended it, and what the job's own program
// reported, as checked at done.
//
// The program's report is its `result.json` as the protocol has it (`JobResult`), never a copy in
// another shape, so what the requester reads is what the job program wrote. It is bounded by the
// file's own budget at done (`FILE_MAX`, 1 MiB) and the checks there: at most 500 events, each
// message within 8 KiB, no NUL.
//
// A review's findings (`review.json`) and an answer (`answer.md`) are delivered beside the report,
// as the done check decoded them: the task's own file, only when its outcome is done. They are
// bounded by their files' budgets at done (2 MiB, 64 KiB). The whole delivery is put together when
// a requester fetches it, from the record and the stored parts, never stored whole and never put on
// a queue: a queue's message only names the attempt.
//
// What the job spent is `metered`, from the model proxy's record of the whole job as the runner
// keeps it (`meter.ts`), read once the job has ended; none for a job never granted the proxy.
//
// `unavailable` is the program's word that the provider would not run the agent. It stands only as
// the refund rule allows: a provider refused at least once and no model ever answered, by that same
// record. Otherwise the requester is told `failed`, with the same reason.
import type { Metered } from "@mergeloop/core";
import type { JobOutcome, JobResult, ReviewOutput } from "@mergeloop/protocol";
import { BUNDLE_FILE } from "@mergeloop/protocol";
import * as Effect from "effect/Effect";
import type * as J from "./job.ts";
import type * as Mailbox from "./mailbox.ts";
import type * as R from "./runner.ts";

/** Who a job is: the parts of its request the runner's key is made of. */
export type Who = Pick<J.Request, "requesterTag" | "installationId" | "repoId" | "requesterId">;

export const whoOf = (r: J.Request): Who => ({
  requesterTag: r.requesterTag,
  installationId: r.installationId,
  repoId: r.repoId,
  requesterId: r.requesterId,
});

/** What the proxy's record says of the job's model calls, as the refund rule reads it. */
export interface Answered {
  readonly refusals: number;
  readonly responses: number;
}

/** What one attempt's delivery carries. */
export interface Delivered {
  readonly who: Who;
  readonly attempt: number;
  /** The request this attempt ran, as the runner holds it, and its digest. */
  readonly request: J.Request;
  readonly digest: string;
  /** How the runner ended the attempt. */
  readonly ending: R.Result;
  /**
   * What the job's program reported, checked at done, its outcome as the refund rule allows it.
   * None when no program reported: a clean rebase the Publisher did alone, or one that never ran.
   */
  readonly ran: JobResult | null;
  /** A done review's findings, as checked at done; else none. */
  readonly review: ReviewOutput | null;
  /** A done question's answer, as checked at done; else none. */
  readonly answer: string | null;
  /** What the job spent, by the model proxy's record; none for a job never granted the proxy. */
  readonly metered: Metered.Summary | null;
}

/** The JobBox's files at done, each whole by name; the bundle only as there (`true`). */
export type Files = Readonly<Record<string, Uint8Array | true>>;

const concat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

/**
 * A done's files from its parts as stored (`read`): each file whole by name, its parts in order;
 * the bundle only as there. Or the first part that cannot be read: one not stored, or one whose
 * `seq` is no whole number from 0 or another part's, which the mailbox never stores. Kept on an
 * object with no prototype, so every name is a file of its own.
 */
export const filesOf = <E>(
  parts: ReadonlyArray<Mailbox.Part>,
  read: (part: Mailbox.Part) => Effect.Effect<Uint8Array | undefined, E>,
): Effect.Effect<
  | { readonly _tag: "Files"; readonly files: Files }
  | { readonly _tag: "Unreadable"; readonly part: Mailbox.Part; readonly why: string },
  E
> =>
  Effect.gen(function* () {
    const files: Record<string, Uint8Array | true> = Object.create(null);
    const seqs = new Set<number>();
    for (const p of parts) {
      if (!Number.isSafeInteger(p.seq) || p.seq < 0)
        return { _tag: "Unreadable", part: p, why: "has no seq of a part" } as const;
      if (seqs.has(p.seq))
        return { _tag: "Unreadable", part: p, why: "has the seq of another part" } as const;
      seqs.add(p.seq);
    }
    for (const p of parts.toSorted((a, b) => a.seq - b.seq)) {
      if (p.name === BUNDLE_FILE) {
        files[p.name] = true;
        continue;
      }
      const bytes = yield* read(p);
      if (bytes === undefined)
        return { _tag: "Unreadable", part: p, why: "is not stored" } as const;
      const had = files[p.name];
      files[p.name] = had instanceof Uint8Array ? concat(had, bytes) : bytes;
    }
    return { _tag: "Files", files } as const;
  });

/** What the job's program handed back, as the done check decoded it. */
export interface Handed {
  readonly result: JobResult;
  readonly review?: ReviewOutput;
  readonly answer?: string;
}

/** The done check's answer, as the job program's `Handed.check` gives it. */
export type Checked =
  | ({ readonly _tag: "Accepted" } & Handed)
  | { readonly _tag: "Invalid"; readonly reason: string };

/**
 * How the machine takes a JobBox's files at done: refused, the checks' reason; an outcome other than
 * done, `Unfinished` with its reason; done, the parts it handed back as its output (their SHA-256,
 * in the order uploaded), for the Publisher or the requester to read.
 */
export const endingOf = (checked: Checked, parts: ReadonlyArray<Mailbox.Part>): R.Result => {
  if (checked._tag === "Invalid")
    return { _tag: "Failure", failure: "Invalid", reason: checked.reason };
  const o = checked.result.outcome;
  if (o.type !== "done") return { _tag: "Failure", failure: "Unfinished", reason: o.reason };
  return {
    _tag: "Output",
    output: parts
      .toSorted((a, b) => a.seq - b.seq)
      .map((p) => p.sha256)
      .join(","),
  };
};

/**
 * The outcome as the requester is told it: `unavailable` only when a provider refused and no model
 * ever answered, by the proxy's record of the whole job; else `failed`, with the same reason. A job
 * granted no model (`answered` none) is never unavailable.
 */
export const allowed = (outcome: JobOutcome, answered: Answered | null): JobOutcome =>
  outcome.type === "unavailable" &&
  !(answered !== null && answered.refusals > 0 && answered.responses === 0)
    ? { type: "failed", reason: outcome.reason }
    : outcome;

/** The program's report as delivered: its outcome as the refund rule allows. */
export const ranOf = (result: JobResult, answered: Answered | null): JobResult => ({
  ...result,
  outcome: allowed(result.outcome, answered),
});

/**
 * The delivery of `job`'s attempt, ended as `ending`, with what its program handed back (none when
 * no program reported) and what the proxy's record metered of it (none when never granted).
 */
export const deliveredOf = (
  job: R.Job,
  ending: R.Result,
  handed: Handed | null,
  metered: Metered.Summary | undefined,
): Delivered => ({
  who: whoOf(job.request),
  attempt: job.attempt,
  request: job.request,
  digest: job.digest,
  ending,
  ran: handed === null ? null : ranOf(handed.result, metered ?? null),
  review: handed?.review ?? null,
  answer: handed?.answer ?? null,
  metered: metered ?? null,
});
