// The runner's job slots (`JobRunner.ts`'s `Slots` port), over RPC to the one slots object
// (`JobSlotsObject.ts`), named by the runner's key.
//
// The key is the object's own (`J.keyOf` of who asked, which the platform names the object by),
// one for its whole life. An acquire, which has the job, writes it to the object's row (`key`)
// before it asks; a release reads it there. So a release owed after the job's record is gone (a
// start refused, gone stale, at capacity, or purged) still names its lease. No key written is no
// acquire ever asked: there is nothing to release.
//
// What each answers, and why:
// - `acquire`: a lease granted (`Acquired`), or the one this attempt already holds (`Held`, which
//   the slots answer before the request's age is judged), is `Did`. `AtCapacity`, `Busy`,
//   `Superseded` and `Stale` say no lease of the attempt is written: `DidNot`. `KeyReused`, a lease
//   of another installation under this key, is `Unknown`: never a refusal, which the runner
//   answers with a release. A call that failed, or no job held, is `Unknown`: the lease may have
//   been granted and its answer lost; the runner asks again, the same attempt and acceptance, which
//   the slots answer `Held`.
// - `release`: the attempt released, whether it held the lease (`true`) or not (`false`, its
//   release remembered so it never takes one); either is `Did`. A call that failed is `Unknown`;
//   the runner asks again. The key names the installation: it is a digest of it, with the
//   repository and the requester, so another installation's lease is under another key.
// A lease whose runner never releases it is the slots' to end: past its ceiling their reconcile
// asks the runner, and frees it once the runner's containers are known destroyed.
import * as Effect from "effect/Effect";
import * as JR from "./JobRunner.ts";
import type { Acquire } from "./JobSlots.ts";
import type { JobSlotsShape } from "./JobSlotsObject.ts";
import { NAME } from "./JobSlotsObject.ts";
import * as J from "./job.ts";
import type * as R from "./runner.ts";

/** The slots' namespace, as the runner reaches the one object in it. */
export interface SlotsNamespace {
  readonly getByName: (name: string) => Pick<JobSlotsShape, "acquire" | "release">;
}

/** The object's row of its key. */
export interface KeyRow {
  readonly get: Effect.Effect<string | undefined>;
  readonly put: (key: string) => Effect.Effect<void>;
}

export interface Deps {
  readonly slots: SlotsNamespace;
  /** The job the object holds, if any: an acquire's key and installation. */
  readonly job: Effect.Effect<R.Job | undefined>;
  readonly key: KeyRow;
}

/** What the runner is told of each answer of an acquire. */
const ACQUIRED: { readonly [T in Acquire["_tag"]]: "Did" | "DidNot" | "Unknown" } = {
  Acquired: "Did",
  Held: "Did",
  AtCapacity: "DidNot",
  Busy: "DidNot",
  Superseded: "DidNot",
  Stale: "DidNot",
  KeyReused: "Unknown",
};

/** The runner's slots port. */
export const make = (deps: Deps): JR.Slots => {
  const slots = Effect.try(() => deps.slots.getByName(NAME));
  /** Any failure of the call as nothing known. */
  const known = <D, N>(e: Effect.Effect<JR.Answer<D, N>, unknown>) =>
    Effect.catchCause(e, () => Effect.succeed(JR.Unknown as JR.Answer<D, N>));
  return {
    acquire: (attempt, acceptedAt) =>
      known(
        Effect.gen(function* () {
          const job = yield* deps.job;
          if (job === undefined) return JR.Unknown;
          const key = yield* J.keyOf(job.request);
          yield* deps.key.put(key);
          const got = yield* (yield* slots).acquire({
            key,
            installationId: job.request.installationId,
            attempt,
            acceptedAt,
          });
          const told = ACQUIRED[got._tag];
          return told === "Did" ? JR.Did() : told === "DidNot" ? JR.DidNot() : JR.Unknown;
        }),
      ),
    release: (attempt, acceptedAt) =>
      known(
        Effect.gen(function* () {
          const key = yield* deps.key.get;
          if (key === undefined) return JR.Did();
          yield* (yield* slots).release(key, attempt, acceptedAt);
          return JR.Did();
        }),
      ),
  };
};
