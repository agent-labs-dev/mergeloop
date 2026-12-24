// What a queued PR needs next from the agent that queued it: `next_need` of
// `crates/web/src/need.rs` (`GET /api/w/:id/repos/:owner/:name/pulls/:number/next`), on the
// decision (`needDecide.ts`) and its words (`needBrief.ts`).
//
// `caller.repo`, and the id it judged (`repoIdIn`); one of the caller's `v1` allowance, as an
// `/api/v1` call, however long the call holds. Then, once a call, the repo's standing as
// `PullStatus` reads it (`PullStatus.repo`: our row, and what holds a PR there now, the billing
// gate and the keys, a 50-second-old answer at most, as any route's). A repo whose queue does not
// run (off, paused, or one we hold no row of) needs `off` at once: nothing more is read, no exit,
// no event, no head. Of a repo whose queue runs, each read is one RPC of its object, from one
// transaction (`QueueLanes.need`): the PR's place, its last exit, the newest `EVENTS_READ` events
// of the PR or of the stack's layer that holds it, and when it last joined the queue. An ejection
// out of the queue is told against the PR's head, read from GitHub (as the App) once a call; a
// head GitHub says is gone is told as the Rust's, the ejection as the PR's need. No App fails the
// call 409, as the Rust's; any other failure of the read, a GitHub limit or GitHub down, fails it
// too, never read as no head.
//
// A PR held by its review while that review's post is owed (`QueueRead.posting`, from the read's
// own reviews) waits: what the review asks is not on GitHub yet, whatever owed the post.
//
// A need the agent saw (`after`), or a wait, is read again every `POLL_MS` until `wait` seconds
// pass, at most `MAX_WAIT` (50): then the answer is the need as it is, `wait` if it is the one the
// agent saw. A merged PR or a repo whose queue does not run answers at once. While a PR waits on a
// human, the need is `human` (the CLI's exit 12) and is answered at once, unless the agent passes
// it back as `after`: then the call holds for its `wait`, reading again, until the human acts.
// A Worker holds a request open as long as its caller stays connected, and a sleep spends no CPU,
// so the Rust's 50 seconds hold here too. One caller holds at most `MAX_HELD` calls at once in an
// isolate: past it a call is answered at once, `wait` for a need it saw, which the agent's loop
// asks again. The most one hold costs: 17 object RPCs, the standing's D1 reads once, one GitHub
// read of the head: well within a Worker's 1,000 subrequests a request.
//
// Unlike the Rust, on purpose: a PR of a repo whose queue does not run needs `off`, whatever its
// exits, even one enqueued after its last exit, which the Rust reads as joining the queue, `wait`.
// A head read GitHub limits or fails fails the call, where the Rust reads every failure as no head.

import { TooManyRequests } from "@mergeloop/api/errors";
import { NeedHandlers } from "@mergeloop/api/handlers";
import type { NeedViews } from "@mergeloop/api/routes";
import { AuthConfig, CurrentCaller } from "@mergeloop/auth";
import { type PrNumber, RepoName } from "@mergeloop/core";
import { Vault } from "@mergeloop/vault";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { authError, internal, repo } from "./common.ts";
import {
  callerKey,
  Limiter,
  type LimiterShape,
  POLICIES,
  scoped,
  TOKEN_KEY_LABEL,
} from "./Limiter.ts";
import { needView, type Reader, waiting } from "./needBrief.ts";
import { decide, type NeedEvent, type NeedExit } from "./needDecide.ts";
import { onOneClock } from "./OneClock.ts";
import { PullStatus, type QueueRead } from "./pullStatus.ts";
import { QueueLanes } from "./queue.ts";
import { GitHubAccess, type GitHubAccessShape, onGitHub } from "./repoGitHub.ts";
import { V1_LIMITED } from "./v1.ts";
import { prNumberOf } from "./v1Routes.ts";

/** The longest a call waits for something new, in seconds: the Rust's. */
export const MAX_WAIT = 50;
/** How often a waiting call reads the PR again: the Rust's. */
export const POLL_MS = 3_000;
/** The PR's newest events read for the one that began its need: the Rust's. */
export const EVENTS_READ = 50;
/** The most calls one caller holds at once, in an isolate: past it, a call is answered at once. */
export const MAX_HELD = 4;

/** What the object answers of a PR for its need, from one transaction, as it crosses the RPC. */
export interface NeedRead {
  /** The PR's place and last exit, as a status reads them (`objectRead`). */
  readonly read: QueueRead;
  readonly exit: {
    readonly id: number;
    readonly outcome: string;
    readonly detail: string;
    readonly head: string | null;
    readonly at: string;
  } | null;
  readonly events: ReadonlyArray<NeedEvent>;
  readonly enqueued: string | null;
}

export interface NeedDeps {
  readonly status: Context.Service.Shape<typeof PullStatus>;
  readonly queues: Context.Service.Shape<typeof QueueLanes>;
  readonly access: GitHubAccessShape;
  readonly limiter: LimiterShape;
  /** The vault's keyed digest of a token, as the limiter keys a token's caller. */
  readonly tokenDigest: (token: string) => Effect.Effect<string, unknown>;
  readonly publicUrl: string;
}

const exitOf = (e: NeedRead["exit"]): Option.Option<NeedExit> =>
  e === null ? Option.none() : Option.some({ ...e, head: Option.fromNullishOr(e.head) });

/** The calls each caller holds now in this isolate, by the limiter's key of them: the handlers are
 * built for each request, so the count lives here. */
const held = new Map<string, number>();

export const make = (d: NeedDeps) => {
  const failed = internal("a PR's need");
  const msNow = Effect.map(Clock.monotonicTimeNanos, (n) => Number(n / 1_000_000n));

  /** One `v1` of the caller's allowance for the call; the caller's key, for the cap. */
  const spend = Effect.gen(function* () {
    const caller = yield* CurrentCaller;
    const key = yield* callerKey(caller, d.tokenDigest).pipe(Effect.mapError(failed));
    const took = yield* Effect.result(d.limiter.take("v1", scoped(d.publicUrl, key)));
    if (took._tag === "Failure") {
      yield* Effect.logWarning("the limiter could not count a next_need call: served").pipe(
        Effect.annotateLogs({ reason: took.failure.reason }),
      );
    } else if (!took.success) {
      return yield* new TooManyRequests({
        message: V1_LIMITED,
        retryAfterSecs: POLICIES.v1.periodSecs,
      });
    }
    return key;
  });

  /** The PR's head, as the App reads it: none where GitHub says the PR or its head is gone. */
  const headOf = (a: Asked) =>
    d.access.withInstallation(a.id, (i) =>
      onGitHub(
        i.github.pullHead(a.name, a.number).pipe(
          Effect.map(Option.some),
          // Gone, the ejection is told as the PR's need, as the Rust's. Any other failure, a limit
          // or GitHub down, is no answer: it fails the call, which the agent asks again.
          Effect.catchIf(
            (e) => e._tag === "GitHubNotFound",
            (e) =>
              Effect.as(
                Effect.logWarning("could not read the PR head").pipe(
                  Effect.annotateLogs({ repo: a.name.toString(), pr: a.number, error: e.what }),
                ),
                Option.none<string>(),
              ),
          ),
        ),
      ),
    );

  /** The need as it is now: of a repo whose queue runs, one object RPC. */
  const read = (
    a: Asked,
    mergeloop: NeedViews.NeedView["status"]["mergeloop"],
    head: { value: Option.Option<Option.Option<string>> },
    after: Option.Option<string>,
    reader: Reader,
  ) =>
    Effect.gen(function* () {
      const got = yield* d.queues
        .need(a.repoId, a.name, a.number, EVENTS_READ)
        .pipe(Effect.mapError(failed));
      const status = d.status.stateOf(a.name, mergeloop, got.read, a.number);
      const exit = exitOf(got.exit);
      // Only an ejection out of the queue is told against the PR's head.
      const judged = Option.exists(
        exit,
        (e) => e.outcome === "ejected" && status.queue === null && Option.isSome(e.head),
      );
      if (judged && Option.isNone(head.value)) head.value = Option.some(yield* headOf(a));
      const decided = yield* decide(
        status,
        exit,
        got.events,
        Option.fromNullishOr(got.enqueued),
        judged ? Option.flatten(head.value) : Option.none(),
        after,
        got.read.posting,
        got.read.answering,
      );
      return needView(status, decided, reader);
    });

  /** The need of a repo whose queue does not run: `off`, from its standing alone. */
  const off = (a: Asked, mergeloop: NeedViews.NeedView["status"]["mergeloop"], reader: Reader) =>
    Effect.map(
      decide(
        d.status.stateOf(a.name, mergeloop, { lanes: [], exits: [] }, a.number),
        Option.none(),
        [],
        Option.none(),
        Option.none(),
        Option.none(),
      ),
      (decided) =>
        needView(
          d.status.stateOf(a.name, mergeloop, { lanes: [], exits: [] }, a.number),
          decided,
          reader,
        ),
    );

  return onOneClock(
    NeedHandlers.of({
      nextNeed: ({ params, query }) =>
        Effect.gen(function* () {
          const id = yield* repo(params.id, params.owner, params.name);
          const number = (yield* prNumberOf(params.number)) as PrNumber;
          const name = Option.getOrThrow(RepoName.parse(`${params.owner}/${params.name}`));
          const repoId = yield* Effect.flatMap(CurrentCaller, (c) =>
            Effect.catch(c.repoIdIn(id, name), authError),
          );
          const key = yield* spend;
          const after = Option.fromNullishOr(query.after);
          const reader: Reader = query.for_daemon === true ? "daemon" : "agent";
          const a: Asked = { id, repoId, name, number };
          const mergeloop = yield* d.status
            .repo({ repoId, name }, Option.some(id))
            .pipe(Effect.mapError(failed));
          if (mergeloop.state !== "on") return yield* off(a, mergeloop, reader);
          // Past its cap, the caller's call holds nothing: answered as a wait of none.
          const holding = held.get(key) ?? 0;
          const wait =
            holding >= MAX_HELD || query.wait === undefined
              ? 0
              : typeof query.wait === "number"
                ? Math.min(query.wait, MAX_WAIT)
                : MAX_WAIT;
          const deadline = (yield* msNow) + wait * 1000;
          const head = { value: Option.none<Option.Option<string>>() };
          held.set(key, holding + 1);
          return yield* Effect.gen(function* () {
            while (true) {
              const view = yield* read(a, mergeloop, head, after, reader);
              const seen = Option.contains(after, view.id);
              const settled = view.needs === "merged" || view.needs === "off";
              if (settled || (!seen && view.needs !== "wait")) return view;
              if ((yield* msNow) + POLL_MS > deadline) return seen ? waiting(view) : view;
              yield* Effect.sleep(POLL_MS);
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                const now = (held.get(key) ?? 1) - 1;
                if (now <= 0) held.delete(key);
                else held.set(key, now);
              }),
            ),
          );
        }),
    }),
  );
};

/** The repo and PR a call is about, by the id its rule judged. */
interface Asked {
  readonly id: number;
  readonly repoId: number;
  readonly name: RepoName;
  readonly number: PrNumber;
}

export const NeedLive: Layer.Layer<
  NeedHandlers,
  never,
  PullStatus | QueueLanes | GitHubAccess | Limiter | Vault | AuthConfig
> = Layer.effect(
  NeedHandlers,
  Effect.gen(function* () {
    const vault = yield* Vault;
    return make({
      status: yield* PullStatus,
      queues: yield* QueueLanes,
      access: yield* GitHubAccess,
      limiter: yield* Limiter,
      tokenDigest: (t) => vault.keyedDigest(TOKEN_KEY_LABEL, t),
      publicUrl: (yield* AuthConfig).publicUrl,
    });
  }),
);
