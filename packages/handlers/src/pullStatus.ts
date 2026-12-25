// What MergeLoop knows of a PR: `statuses` and `RepoStatusView::read` of `crates/web/src/v1.rs`.
// `PullStatus.of` is the one place a route reads a PR's status from: whether the repo uses
// MergeLoop and what would hold a PR queued now, the PR's place in its queue, and how it last left
// one. Each route that tells a PR's status takes it from here: `/api/v1`, and `pull_status`,
// `list_open_pulls`, `queue_pull` and `next_need` as they are ported. It reads nothing of the
// sandbox nor of the review worker: a review shows as its store last has it.
//
// Which repo: the one GitHub names to the caller at the name asked, by its id (`Caller.repoOn`),
// never one a store finds by a name. Our row for that id may carry another name, a rename it has
// not caught up with: the view answers under the name asked.
//
// Where it reads:
// - the repo's row in D1 (`Workspaces.repoState`), by its id. Without a live row (never ours, or
//   forgotten) the repo is off and nothing more of it is read, D1's projections included;
// - for a repo whose queue runs, its object, once (`QueueLanes.read`): its lanes as the queue's
//   route shows them, the newest review of each PR folded in, and the PRs' last exits, in one
//   transaction, so a PR that just left its lane is seen with its exit, never as neither queued nor
//   gone. Any other repo's object is never asked, nor made: it has no lanes, and how its PRs last
//   left reads from D1's projection of the exits (`History.lastExits`), as the Rust's store has it;
// - a repo's events (`events`) likewise: its object's for a repo whose queue runs, else D1's
//   projection of them (`History.events`);
// - billing's gate, where billing is on (`QueueBilling`), and the vault's model keys. A failure of
//   any read fails the status (`PullStatusFailed`): never read as off, nor as a key it has.
//
// Unlike the Rust, on purpose:
// - a repo of a suspended installation is off, as its queue runs it (`isOn`); the Rust's read it
//   as on;
// - the repo is GitHub's by id; the Rust's read its rows by the name asked;
// - an off repo's last exits are D1's projection, which trails its object, where the Rust has one
//   store. No object writes the projection yet, so today an off repo reads no exits at all.
import type { V1 } from "@mergeloop/api";
import type { ApiViews, Views } from "@mergeloop/api/routes";
import { ProviderVerdict, plansFromWorkspace, QueueBilling } from "@mergeloop/billing";
import { type PrNumber, Provider, type RepoName, Spend } from "@mergeloop/core";
import { type EventRecord, RepoStore, type ReviewStore, type StoreError } from "@mergeloop/store";
import { Scope, Vault } from "@mergeloop/vault";
import { History, isOn, type RepoState, Workspaces } from "@mergeloop/workspace";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { holdView, lanesRead } from "./laneViews.ts";
import { QueueLanes } from "./queue.ts";
import { Stripe } from "./Stripe.ts";

/** How a PR last left its queue, as the repository's object keeps it. */
export interface LastExit {
  readonly pr: number;
  /** `merged`, `merged-outside`, `ejected`, `dequeued` or `cancelled`. */
  readonly outcome: string;
  /** The merge commit, or why. */
  readonly detail: string;
  readonly at: string;
}

/** What a repository's object answers of some of its PRs, from one transaction. */
export interface QueueRead {
  /** Its lanes, as the queue's route shows them. */
  readonly lanes: ReadonlyArray<Views.LaneView>;
  /** Each PR's last exit, of those that left. */
  readonly exits: ReadonlyArray<LastExit>;
  /**
   * The PRs in its lanes whose newest review's post is owed, not yet on GitHub: of a review that
   * holds them, not of an approval.
   */
  readonly posting?: ReadonlyArray<number>;
  /**
   * The PRs in its lanes whose newest review, which holds them, has a question its agent has not
   * answered, or a reply its answer owes.
   */
  readonly answering?: ReadonlyArray<number>;
}

/** `QueueRead` of `prs`, read inside the repository's object, over its stores. */
export const queueRead = (
  repo: RepoName,
  prs: ReadonlyArray<PrNumber>,
): Effect.Effect<QueueRead, StoreError, RepoStore | ReviewStore> =>
  Effect.gen(function* () {
    const { lanes, posting, answering } = yield* lanesRead(repo);
    const exits = yield* (yield* RepoStore).lastExits(prs);
    return {
      lanes,
      posting,
      // Where no question waits, the read is as it was before questions.
      ...(answering.length === 0 ? {} : { answering }),
      exits: exits.map((e) => ({ pr: e.pr, outcome: e.outcome, detail: e.detail, at: e.at })),
    };
  });

/** One of a repository's queue events, as its object keeps it. */
export type QueueEvent = EventRecord;

/** A repository's events, newest first, of `pr` or of all: read inside its object. */
export const queueEvents = (
  pr: Option.Option<PrNumber>,
  limit: number,
): Effect.Effect<ReadonlyArray<QueueEvent>, StoreError, RepoStore> =>
  Effect.flatMap(RepoStore, (store) => store.events(pr, limit));

/** `EventView::from`: an event of `repo`, with the agent's run it tells of, if it tells of one. */
export const eventView = (repo: string, e: QueueEvent): ApiViews.EventView => ({
  repo,
  pr: e.pr,
  at: e.at,
  kind: e.kind,
  message: e.message,
  spend: Option.getOrNull(
    Option.map(Spend.parse(e.kind, e.message), (s) => ({
      task: s.task,
      done: s.done,
      files: s.files,
      turns: s.turns,
      cost_usd: Option.getOrNull(s.costUsd),
      model: Option.getOrNull(s.model),
      effort: Option.getOrNull(s.effort),
    })),
  ),
});

/** A read of a PR's status failed: the store, the repo's object, the plan or the vault. */
export class PullStatusFailed extends Data.TaggedError("PullStatusFailed")<{
  readonly what: string;
  readonly cause: unknown;
}> {
  /** What failed, and why, as its log line says it. */
  override get message(): string {
    const c = this.cause as { readonly _tag?: string; readonly message?: string } | undefined;
    const why = [c?._tag, c?.message].filter((x) => x !== undefined && x !== "").join(": ");
    return why === "" ? this.what : `${this.what}: ${why}`;
  }
}

/** The repo a status is about: GitHub's id of it, and the name the caller asked by. */
export interface Asked {
  readonly repoId: number;
  readonly name: RepoName;
}

/** The repo's status before what holds it: `RepoStatusView::new`. */
export const repoStatus = (
  installed: boolean,
  state: Option.Option<RepoState>,
): V1.RepoStatusView => {
  const s = Option.getOrUndefined(state);
  const on = installed && s !== undefined && isOn(s);
  const configError = s === undefined ? null : Option.getOrNull(s.configError);
  return {
    state: !on ? "off" : configError !== null ? "paused" : "on",
    installed,
    has_config: s?.hasConfig ?? false,
    override:
      s === undefined ? null : Option.getOrNull(Option.map(s.enabled, (e) => (e ? "on" : "off"))),
    config_error: configError,
    hold: null,
    missing_key: null,
  };
};

const TASK_WORDS: Record<Spend.SpendTask, string> = {
  rebase: "resolve a rebase's conflicts",
  fix: "fix failed checks",
  review: "review PRs",
};

/** What the workspace lacks for `missing`, by provider in their order, and where to add it. */
export const missingKeyMessage = (
  missing: ReadonlyArray<{ readonly task: Spend.SpendTask; readonly provider: Provider.Provider }>,
  settingsUrl: string,
): string => {
  const providers = [...new Set(missing.map((t) => t.provider))];
  const lacks = providers.map((p) => {
    const tasks = missing.filter((t) => t.provider === p).map((t) => TASK_WORDS[t.task]);
    return `no ${Provider.credential(p)} for the agent to ${tasks.join(" or ")}`;
  });
  return `the workspace has ${lacks.join(", and ")}: add one in the dashboard's settings, ${settingsUrl}`;
};

/** A queued PR's place: the first lane entry that holds it, in the order the queue takes them. */
export const queueOf = (
  lanes: ReadonlyArray<Views.LaneView>,
  number: number,
): V1.QueueView | null => {
  for (const lane of lanes) {
    const place = lane.entries.findIndex((e) =>
      (e.layers.length === 0 ? [e.number] : e.layers).includes(number),
    );
    const e = lane.entries[place];
    if (e === undefined) continue;
    return {
      trunk: lane.trunk,
      state: e.state === "active" ? "running" : e.state,
      stage: e.stage,
      hold: e.hold,
      priority: e.priority,
      position: place + 1,
      // A stack's entry has its id; a PR's, none.
      stack: e.stack_id === null ? null : { id: e.stack_id, layers: e.layers },
      batch_pr: e.state === "active" ? lane.batch : null,
    };
  }
  return null;
};

/** Each PR's state, in the order asked, from what its repo's status and object said. */
export const pullStates = (
  repo: RepoName,
  publicUrl: string,
  mergeloop: V1.RepoStatusView,
  read: QueueRead,
  numbers: ReadonlyArray<number>,
): Array<V1.PullStateView> =>
  numbers.map((number) => {
    const queue = queueOf(read.lanes, number);
    // How it last left, unless it came back since.
    const exit = queue === null ? read.exits.find((e) => e.pr === number) : undefined;
    const merged = exit?.outcome === "merged" || exit?.outcome === "merged-outside";
    return {
      repo: repo.toString(),
      number,
      url: `${publicUrl.replace(/\/+$/, "")}/${repo.owner}/${repo.name}/pull/${number}`,
      mergeloop,
      queue,
      merged: exit !== undefined && merged ? { at: exit.at, sha: exit.detail } : null,
      ejected:
        exit !== undefined && exit.outcome === "ejected"
          ? { at: exit.at, reason: exit.detail }
          : null,
    };
  });

export interface PullStatusShape {
  /**
   * What MergeLoop knows of each of `numbers`, PRs of the repo GitHub named to the caller (by its
   * id, never by a name a store keeps), which the App's `installation` is on, if one is: in the
   * order asked, under the name asked.
   */
  readonly of: (
    repo: Asked,
    installation: Option.Option<number>,
    numbers: ReadonlyArray<PrNumber>,
  ) => Effect.Effect<ReadonlyArray<V1.PullStateView>, PullStatusFailed>;
  /**
   * PR `number`'s state from what its repo's object read (`read`) and the repo's status read before
   * (`mergeloop`, `repo`'s), named as `name`: `of`'s answer, the object read by the caller.
   */
  readonly stateOf: (
    name: RepoName,
    mergeloop: V1.RepoStatusView,
    read: QueueRead,
    number: PrNumber,
  ) => V1.PullStateView;
  /**
   * Whether the repo GitHub named to the caller uses MergeLoop, and what would hold a PR queued
   * there now: `of`'s `mergeloop`, without reading the repo's object.
   */
  readonly repo: (
    repo: Asked,
    installation: Option.Option<number>,
  ) => Effect.Effect<V1.RepoStatusView, PullStatusFailed>;
  /**
   * The queue events of the repo GitHub named to the caller (by its id), in installation
   * `installationId`, newest first, at most `limit`, of `pr` or of all, under the name asked:
   * none for a repo the installation has no row of.
   */
  readonly events: (
    repo: Asked,
    installationId: number,
    pr: Option.Option<PrNumber>,
    limit: number,
  ) => Effect.Effect<ReadonlyArray<ApiViews.EventView>, PullStatusFailed>;
}

const NONE: QueueRead = { lanes: [], exits: [] };

const failed =
  (what: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.mapError(self, (cause) => new PullStatusFailed({ what, cause }));

export class PullStatus extends Context.Service<PullStatus, PullStatusShape>()(
  "@mergeloop/handlers/PullStatus",
) {
  /** Over the stores, the repos' objects, billing's gate and the vault; `publicUrl`'s links. */
  static readonly layer = (config: { readonly publicUrl: string }) =>
    Layer.effect(
      PullStatus,
      Effect.gen(function* () {
        const workspaces = yield* Workspaces;
        const history = yield* History;
        const queues = yield* QueueLanes;
        const billing = yield* QueueBilling;
        const vault = yield* Vault;

        /** What would hold or stop a PR of `repo` queued now, as the queue's next tick has it. */
        const holding = (repo: RepoName, id: number, state: RepoState, view: V1.RepoStatusView) =>
          Effect.gen(function* () {
            if (view.state === "off") return view;
            const held = Option.isSome(state.private)
              ? yield* billing
                  .gate(id, repo.owner, state.private.value)
                  .pipe(failed("the workspace's plan"))
              : Option.none();
            const missing = yield* Effect.filter(state.agent, (t) =>
              Effect.map(
                vault
                  .hasModelKey(Scope.installation(id), t.provider)
                  .pipe(failed("the workspace's model keys")),
                (has) => !has,
              ),
            );
            const settings = `${config.publicUrl.replace(/\/+$/, "")}/${repo.owner}/settings`;
            return {
              ...view,
              hold: Option.getOrNull(Option.map(held, (h) => holdView(h.reason))),
              missing_key:
                missing.length === 0
                  ? null
                  : {
                      tasks: missing.map((t) => ({ task: t.task, provider: t.provider })),
                      message: missingKeyMessage(missing, settings),
                      settings_url: settings,
                    },
            } satisfies V1.RepoStatusView;
          });

        /**
         * The PRs' last exits as D1's projection of the object keeps them: for a repo whose queue
         * does not run, whose object is not asked, so a read makes none.
         */
        const projected = (id: number, repoId: number, numbers: ReadonlyArray<PrNumber>) =>
          Effect.map(
            history.lastExits(id, repoId, numbers).pipe(failed("the exits in D1")),
            (exits): QueueRead => ({
              lanes: [],
              exits: exits.map((e) => ({
                pr: e.pr,
                outcome: e.outcome,
                detail: e.detail,
                at: e.at,
              })),
            }),
          );

        /** The repo's row, if we hold a live one, and its status with what would hold a PR now. */
        const statusOf = ({ repoId, name }: Asked, installation: Option.Option<number>) =>
          Effect.gen(function* () {
            if (Option.isNone(installation))
              return {
                state: Option.none<RepoState>(),
                mergeloop: repoStatus(false, Option.none()),
              };
            const id = installation.value;
            const state = yield* workspaces
              .repoState(id, repoId)
              .pipe(failed("the repo's row in D1"));
            const view = repoStatus(true, state);
            // A repo we hold no live row of, never ours or forgotten: off, and nothing of it read.
            if (Option.isNone(state)) return { state, mergeloop: view };
            return { state, mergeloop: yield* holding(name, id, state.value, view) };
          });

        return PullStatus.of({
          of: (asked, installation, numbers) =>
            Effect.gen(function* () {
              const { repoId, name } = asked;
              const { state, mergeloop } = yield* statusOf(asked, installation);
              if (Option.isNone(installation) || Option.isNone(state))
                return pullStates(name, config.publicUrl, mergeloop, NONE, numbers);
              // Only a repo whose queue runs has lanes: the rest are never asked, nor their objects
              // made. How their PRs last left reads from D1.
              const read = isOn(state.value)
                ? yield* queues.read(repoId, name, numbers).pipe(failed("the repo's object"))
                : yield* projected(installation.value, repoId, numbers);
              return pullStates(name, config.publicUrl, mergeloop, read, numbers);
            }),
          stateOf: (name, mergeloop, read, number) =>
            pullStates(name, config.publicUrl, mergeloop, read, [number])[0] as V1.PullStateView,
          repo: (asked, installation) =>
            Effect.map(statusOf(asked, installation), (s) => s.mergeloop),
          events: ({ repoId, name }, id, pr, limit) =>
            Effect.gen(function* () {
              const state = yield* workspaces
                .repoState(id, repoId)
                .pipe(failed("the repo's row in D1"));
              // A repo we hold no live row of, never ours or forgotten: no events, nothing read.
              if (Option.isNone(state)) return [];
              // As the status: a repo whose queue runs is asked; any other's events read from D1.
              const events = isOn(state.value)
                ? yield* queues.events(repoId, pr, limit).pipe(failed("the repo's object"))
                : yield* history.events(id, repoId, pr, limit).pipe(failed("the events in D1"));
              return events.map((e) => eventView(name.toString(), e));
            }),
        });
      }),
    );
}

/**
 * Billing's gate, as the queue's next tick decides it: where billing is on (`Stripe`), over the
 * workspace's plan in D1; else nothing holds a PR for it, self-hosted.
 */
export const gateLive = (config: { readonly publicUrl: string }) =>
  Layer.unwrap(
    Effect.map(Stripe, (stripe) =>
      Option.isSome(stripe)
        ? QueueBilling.layer(config).pipe(
            Layer.provide(plansFromWorkspace),
            Layer.provide(ProviderVerdict.recorded),
          )
        : QueueBilling.off,
    ),
  );
