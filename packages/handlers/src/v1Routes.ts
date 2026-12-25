// `/api/v1`'s routes, for other apps: `pull` and `pulls` of `crates/web/src/v1.rs`, each PR's
// state as `PullStatus` reads it, with the caller's GitHub token or a MergeLoop session. Each
// answer's ETag is the budget's (`v1.ts`), as is its allowance.
//
// Unlike the Rust, on purpose: a PR number past 32 bits is refused 400, where the Rust's view
// wrote it cut to its low 32 bits; no GitHub PR has one.
import { OutOfRange } from "@mergeloop/api";
import { BadRequest } from "@mergeloop/api/errors";
import { V1Handlers } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { authError, internal } from "./common.ts";
import { onOneClock } from "./OneClock.ts";
import { PullStatus } from "./pullStatus.ts";

/** The most PRs one batch read takes. */
export const MAX_BATCH = 100;

const U32_MAX = 0xffff_ffff;
const NUMBER = /^\+?\d+$/;

const notNumbers = () =>
  new BadRequest({ message: "`numbers` must be PR numbers, comma-separated." });

/** `numbers` of the Rust: each once, in the order given, at least one and at most `MAX_BATCH`. */
export const numbersOf = (list: string): Effect.Effect<ReadonlyArray<number>, BadRequest> => {
  const numbers: Array<number> = [];
  for (const n of list.split(",").map((s) => s.trim())) {
    if (n === "") continue;
    const value = NUMBER.test(n) ? Number(n) : Number.NaN;
    if (!(value <= U32_MAX)) return Effect.fail(notNumbers());
    if (!numbers.includes(value)) numbers.push(value);
  }
  if (numbers.length === 0) return Effect.fail(notNumbers());
  if (numbers.length > MAX_BATCH)
    return Effect.fail(new BadRequest({ message: `At most ${MAX_BATCH} PRs at a time.` }));
  return Effect.succeed(numbers);
};

/**
 * `answer` of the Rust: the numbers, then the repo GitHub names to the caller at `owner/name`, by
 * its id, and the installation the App has on it (`Caller.repoOn`), then its PRs' state.
 */
const answer = (
  owner: string,
  name: string,
  numbers: Effect.Effect<ReadonlyArray<number>, BadRequest>,
) =>
  Effect.gen(function* () {
    const asked = yield* numbers;
    // The path's segments are non-empty and hold no `/`: the name is always one. An encoded `/`
    // is refused by the path's own check, in its own words, where the Rust said "The repo must
    // be owner/name.".
    const repo = Option.getOrThrow(RepoName.parse(`${owner}/${name}`));
    const caller = yield* CurrentCaller;
    const on = yield* Effect.catch(caller.repoOn(repo), authError);
    const status = yield* PullStatus;
    return yield* status
      .of({ repoId: on.repoId, name: repo }, on.installation, asked)
      .pipe(Effect.mapError(internal("a PR's status")));
  });

/** A PR number in a path: refused past 32 bits, which no GitHub PR has. */
export const prNumberOf = (number: number | OutOfRange): Effect.Effect<number, BadRequest> =>
  number instanceof OutOfRange || number > U32_MAX
    ? Effect.fail(new BadRequest({ message: "The PR number must be a PR's." }))
    : Effect.succeed(number);

/** The path's number, as one of a batch. */
const one = (number: number | OutOfRange) => Effect.map(prNumberOf(number), (n) => [n]);

export const make = (status: PullStatus["Service"]) =>
  onOneClock(
    V1Handlers.of({
      pull: ({ params }) =>
        answer(params.owner, params.name, one(params.number)).pipe(
          Effect.flatMap(([p]) =>
            p === undefined ? Effect.die("a read of one PR answered none") : Effect.succeed(p),
          ),
          Effect.provideService(PullStatus, status),
        ),
      pulls: ({ params, query }) =>
        answer(params.owner, params.name, numbersOf(query.numbers)).pipe(
          Effect.map((pulls) => ({ pulls })),
          Effect.provideService(PullStatus, status),
        ),
    }),
  );

export const V1Live: Layer.Layer<V1Handlers, never, PullStatus> = Layer.effect(
  V1Handlers,
  Effect.map(PullStatus, make),
);
