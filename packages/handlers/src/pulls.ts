// Queueing a PR, and taking it out: `queue_pull` and `dequeue_pull` of `crates/web/src/api.rs`.
// The labels do it, put on and taken off as the caller with their own GitHub token, so GitHub
// decides what they may; then the repo's queue is told the PRs changed (`QueueWake`).
//
// `queue_pull`, in order, each a call GitHub may refuse:
// 1. `caller.repo(id, repo)`, the id GitHub names the repo by to the caller (`repoIdIn`), then the
//    caller's token: none is 401. Then the PR number: past 32 bits, 400.
// 2. The PR, read by the App, once (the full query, where the Rust reads only its state over
//    REST: `packages/github` has no such small read): one not open is 409, and no label changes.
// 3. The repo's labels, from its config file over the workspace's defaults.
// 4. With `priority: false`: the stack's open layers (from the PR read at 2), refused 409 past
//    `MAX_RELABELED` before any label is touched; then the priority label off each layer, or the
//    PR, as the caller, one at a time.
// 5. The trigger label on the PR, and the priority label with `priority: true`, in one call.
// 6. `QueueWake.relabeled` for every PR whose labels it changed: the repo's queue, if it runs,
//    is handed a door message marking those PRs changed, and wakes.
// 7. What the queue says will become of it (`queuedMessage`), from `PullStatus`: the repo's
//    status, then the PR's place; a failed read of the place answers what it can (`degraded`).
// A failure at 4 or 5 stops there: the priority labels taken off stay off, the queue is not told,
// and GitHub's webhooks tell it of what changed.
//
// `dequeue_pull` is the settings routes' `dequeue`: 1, 3, then the PR read by the App and its
// stack's open layers, the PR asked always among them (`layersOf`), refused 409 past
// `MAX_RELABELED` before any label comes off; then the trigger label and the priority label off
// each, in that order, as the caller; then 6. A label the PR does not have (GitHub's 404) is
// taken as off. A failure stops there: the layers before it are out of the queue, the rest still
// in it; the webhooks tell the queue of what changed.
//
// Unlike the Rust, on purpose: both routes bound a stack by `MAX_RELABELED`, where the Rust bounds
// neither; `dequeue_pull` always acts on the PR asked, where the Rust's acted on no PR when the
// stack had no open layer, so GitHub never judged the caller; a repo asked by an old name is
// acted on under that name on GitHub (which follows the rename), and by its id in our rows.

import type { V1 } from "@mergeloop/api";
import { Conflict } from "@mergeloop/api/errors";
import { PullsHandlers } from "@mergeloop/api/handlers";
import { CurrentCaller } from "@mergeloop/auth";
import { type PrNumber, type RepoConfig, RepoName } from "@mergeloop/core";
import { User } from "@mergeloop/github";
import { Settings } from "@mergeloop/workspace";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { authError, internal, repo } from "./common.ts";
import { InstanceDefaults } from "./InstanceDefaults.ts";
import { onOneClock } from "./OneClock.ts";
import { PullStatus } from "./pullStatus.ts";
import { asUser, GitHubAccess, type GitHubAccessShape, onGitHub, QueueWake } from "./repoGitHub.ts";
import {
  dequeue,
  githubToken,
  layersOf,
  MAX_RELABELED,
  repoLabels,
  tooManyLayers,
} from "./repoSettings.ts";
import { prNumberOf } from "./v1Routes.ts";

/** `open`: a PR GitHub says is not open is no PR to queue. */
export const openOrWhy = (number: number, state: string): string | undefined =>
  state === "OPEN"
    ? undefined
    : `#${number} is ${state === "MERGED" ? "already merged" : "closed"}: there is nothing to queue.`;

/** `QueuedView::new`'s message: what the queue says will become of a PR just queued. */
export const queuedMessage = (
  status: V1.RepoStatusView,
  queue: V1.QueueView | null,
  ejected: V1.EjectedView | null,
  merged: V1.MergedView | null,
): string => {
  // A recorded exit is of the PR's last run, which may be before this queueing: said with its time.
  const held = (message: string) => `Queued, but it goes on hold: ${message}.`;
  const message =
    queue === null && ejected !== null
      ? `Labeled, but it was last ejected at ${ejected.at}: ${ejected.reason}.`
      : queue === null && merged !== null
        ? `Labeled, but it already merged at ${merged.at} (${merged.sha}).`
        : status.state === "off"
          ? "Labeled, but MergeLoop is off on this repo: nothing merges it."
          : status.state === "paused"
            ? `Queued, but the queue is paused: ${status.config_error ?? ""}.`
            : queue !== null && queue.state === "held" && queue.hold !== null
              ? held(queue.hold.message)
              : // A repo-wide hold gates what is queued already too.
                status.hold !== null
                ? held(status.hold.message)
                : queue !== null
                  ? "Queued."
                  : "Queued, waiting to join the queue on its next tick.";
  return withMissing(message, status);
};

/** `QueuedView::degraded`: labeled, but the read of its place failed. */
export const degradedMessage = (status: V1.RepoStatusView): string =>
  withMissing("Queued. Live queue status is temporarily unavailable; check the queue.", status);

const withMissing = (message: string, status: V1.RepoStatusView) =>
  status.missing_key === null ? message : `${message} Also, ${status.missing_key.message}.`;

export interface PullsDeps {
  readonly access: GitHubAccessShape;
  readonly settings: Context.Service.Shape<typeof Settings>;
  readonly instance: RepoConfig.RepoSettings;
  readonly wake: Context.Service.Shape<typeof QueueWake>;
  readonly status: Context.Service.Shape<typeof PullStatus>;
}

/** The path's repo and PR, once `caller.repo` let the caller at the repo. */
const asked = (params: {
  readonly id: Parameters<typeof repo>[0];
  readonly owner: string;
  readonly name: string;
  readonly number: Parameters<typeof prNumberOf>[0];
}) =>
  Effect.gen(function* () {
    const id = yield* repo(params.id, params.owner, params.name);
    const number = (yield* prNumberOf(params.number)) as PrNumber;
    const name = Option.getOrThrow(RepoName.parse(`${params.owner}/${params.name}`));
    // The repo GitHub names to the caller there, by its id: what the queue is told of.
    const repoId = yield* Effect.flatMap(CurrentCaller, (c) =>
      Effect.catch(c.repoIdIn(id, name), authError),
    );
    return { id, number, name, repoId, token: yield* githubToken };
  });

export const make = (d: PullsDeps) =>
  onOneClock(
    PullsHandlers.of({
      queuePull: ({ params, payload }) =>
        Effect.gen(function* () {
          const { id, number, name, repoId, token } = yield* asked(params);
          const repo = { repoId, name };
          const priority = payload.priority ?? undefined;
          const changed = yield* d.access.withInstallation(id, (i) =>
            Effect.gen(function* () {
              const pr = yield* onGitHub(i.github.pullRequest(name, number));
              const why = openOrWhy(number, pr.state);
              if (why !== undefined) return yield* new Conflict({ message: why });
              const labels = yield* repoLabels(d, i, name);
              const changed: Array<number> = [number];
              if (priority === false) {
                // A stack has priority while any of its layers has the label. Its layers from the
                // read above, counted before any label comes off.
                const all = yield* layersOf(i, name, pr);
                if (all.length > MAX_RELABELED) {
                  return yield* tooManyLayers(
                    all.length,
                    `takes priority off at most ${MAX_RELABELED} PRs at once`,
                    "Take the priority label off its layers on GitHub, then queue it.",
                  );
                }
                for (const n of all) {
                  yield* asUser(name)(User.removeLabel(i.http, token, name, n, labels.priority));
                  changed.push(n);
                }
              }
              const add = priority === true ? [labels.trigger, labels.priority] : [labels.trigger];
              yield* asUser(name)(User.addLabels(i.http, token, name, number, add));
              return { installation: i.id, changed };
            }),
          );
          yield* d.wake.relabeled(changed.installation, repo, changed.changed);
          const status = yield* d.status
            .repo(repo, Option.some(id))
            .pipe(Effect.mapError(internal("the repo's status")));
          // The labels changed: a failed read of the PR's place must not fail the request.
          const pull = yield* Effect.result(d.status.of(repo, Option.some(id), [number]));
          if (pull._tag === "Failure" || pull.success[0] === undefined) {
            yield* Effect.logWarning("queued, but the lane read failed").pipe(
              Effect.annotateLogs({ installation: id, repo: name.toString(), number }),
            );
            return { message: degradedMessage(status), mergeloop: status };
          }
          const p = pull.success[0];
          return {
            message: queuedMessage(status, p.queue, p.ejected, p.merged),
            mergeloop: status,
          };
        }),

      dequeuePull: ({ params }) =>
        Effect.gen(function* () {
          const { id, number, name, repoId, token } = yield* asked(params);
          yield* d.access.withInstallation(id, (i) =>
            dequeue(
              d,
              i,
              token,
              name,
              repoId,
              number,
              "Take the queue labels off its layers on GitHub.",
            ),
          );
        }),
    }),
  );

export const PullsLive: Layer.Layer<
  PullsHandlers,
  never,
  GitHubAccess | Settings | InstanceDefaults | QueueWake | PullStatus
> = Layer.effect(
  PullsHandlers,
  Effect.gen(function* () {
    return make({
      access: yield* GitHubAccess,
      settings: yield* Settings,
      instance: yield* InstanceDefaults,
      wake: yield* QueueWake,
      status: yield* PullStatus,
    });
  }),
);
