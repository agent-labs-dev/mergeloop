// The runner's job slots (`JobRunner.ts`'s `Slots` port), over RPC to the one slots object
// (`JobSlotsObject.ts`), named by the runner's own key and installation, read from the job the
// object holds.
//
// What each answers, and why:
// - `acquire`: a lease granted (`Acquired`), or the one this attempt already holds (`Held`, a
//   replay), is `Did`. A slot the slots refuse (`Busy`, `Superseded`, `Stale`) is `DidNot`: their
//   answer says nothing was granted. A call that failed, or no job held, is `Unknown`: the lease may
//   have been granted and its answer lost. The runner asks again, the same attempt and acceptance,
//   which the slots answer `Held`.
// - `release`: the attempt released, whether it held the lease (`true`) or not (`false`, its
//   release remembered so it never takes one); either is `Did`. A call that failed is `Unknown`;
//   the runner asks again.
// A lease whose runner never releases it is the slots' to end: past its ceiling their reconcile
// asks the runner, and frees it once the runner's containers are known destroyed.
import * as Effect from "effect/Effect";
import * as JR from "./JobRunner.ts";
import type { JobSlotsShape } from "./JobSlotsObject.ts";
import { NAME } from "./JobSlotsObject.ts";
import * as J from "./job.ts";
import type * as R from "./runner.ts";

/** The slots' namespace, as the runner reaches the one object in it. */
export interface SlotsNamespace {
  readonly getByName: (name: string) => Pick<JobSlotsShape, "acquire" | "release">;
}

export interface Deps {
  readonly slots: SlotsNamespace;
  /** The job the object holds, if any: its key and installation name every call. */
  readonly job: Effect.Effect<R.Job | undefined>;
}

/** The runner's slots port. */
export const make = (deps: Deps): JR.Slots => {
  /** The one slots object, and who is asking; none before the object holds a job. */
  const asking = Effect.gen(function* () {
    const job = yield* deps.job;
    if (job === undefined) return undefined;
    const slots = yield* Effect.try(() => deps.slots.getByName(NAME));
    return { slots, key: yield* J.keyOf(job.request), installationId: job.request.installationId };
  });
  /** Any failure of the call, or no job, as nothing known. */
  const known = <D, N>(e: Effect.Effect<JR.Answer<D, N>, unknown>) =>
    Effect.catchCause(e, () => Effect.succeed(JR.Unknown as JR.Answer<D, N>));
  return {
    acquire: (attempt, acceptedAt) =>
      known(
        Effect.gen(function* () {
          const a = yield* asking;
          if (a === undefined) return JR.Unknown;
          const got = yield* a.slots.acquire({
            key: a.key,
            installationId: a.installationId,
            attempt,
            acceptedAt,
          });
          return got._tag === "Acquired" || got._tag === "Held" ? JR.Did() : JR.DidNot();
        }),
      ),
    release: (attempt, acceptedAt) =>
      known(
        Effect.gen(function* () {
          const a = yield* asking;
          if (a === undefined) return JR.Unknown;
          yield* a.slots.release(a.key, attempt, acceptedAt);
          return JR.Did();
        }),
      ),
  };
};
