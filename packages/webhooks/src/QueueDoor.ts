// The queue's door: how a delivery reaches the queue of its repository. In the Rust the web server
// and every queue share one process, so a delivery marks what changed in the store
// (`github_changed`, `set_label_head`) and then calls `Wake`. Here a repository's queue is a
// Durable Object, the one writer of its read cache, so all of that is one message to it, and a
// later ticket implements this port over the object.
//
// Applying a message twice is harmless, as GitHub delivers at least once and a redelivery is a
// repeat by design: a change mark makes the queue read that part again, a second mark only once
// more; `pushed`, `labeled` and `forkLabeled` each state a fact (PR n is at head h; label l went on
// PR n; fork PR n was at head h when l went on), which the object sets, never counts. `delivery`
// is GitHub's id of the delivery, the same on a redelivery, for the object to log, or to skip a
// repeat if it ever needs to.
import { PrNumber, RepoName } from "@mergeloop/core";
import type { Change } from "@mergeloop/store";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Reply } from "./reply.ts";

/** `Change` of `@mergeloop/store`, on the wire as it is in memory. */
export const ChangeSchema: Schema.Codec<Change, Change> = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("repo") }),
  Schema.Struct({ kind: Schema.Literal("pr"), number: PrNumber }),
  Schema.Struct({ kind: Schema.Literal("value"), key: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("values_under"), prefix: Schema.String }),
]);

/** PR `number` was pushed to, and is at `head` now: its jobs for another head stop. */
export interface Pushed {
  readonly number: PrNumber;
  readonly head: string;
}

/**
 * `label` went on open PR `number`. The object knows the repo's trigger label, so it decides: a
 * parked PR is lifted, or a repo whose queue is off tells the PR why nothing queues it.
 */
export interface Labeled {
  readonly number: PrNumber;
  readonly label: string;
}

/**
 * `label` went on fork PR `number` at `head`, at `at` (the payload's `pull_request.updated_at`, in
 * ms): the head it merges, if it merges. None when GitHub's time cannot be read: no pin then.
 */
export interface ForkLabeled {
  readonly number: PrNumber;
  readonly label: string;
  readonly head: string;
  readonly at: Option.Option<number>;
}

/** `label` came off PR `number`, at `at` as `ForkLabeled`'s, of any PR: a pin it ends goes. */
export interface Unlabeled {
  readonly number: PrNumber;
  readonly label: string;
  readonly at: Option.Option<number>;
}

/** One delivery, as the queue of one repository hears it. Every message wakes the queue. */
export interface DoorMessage {
  /** GitHub's `X-GitHub-Delivery`; `""` when the delivery had none. */
  readonly delivery: string;
  /** GitHub's id of the repository: what the object is keyed by. */
  readonly repoId: number;
  /** As the delivery names it now. */
  readonly repo: RepoName;
  /** The installation the delivery ties the repository to. */
  readonly installationId: number;
  /** What the delivery changed of what the queue reads, in the Rust's order. */
  readonly changes: ReadonlyArray<Change>;
  readonly pushed: Option.Option<Pushed>;
  readonly labeled: Option.Option<Labeled>;
  readonly forkLabeled: Option.Option<ForkLabeled>;
  readonly unlabeled: Option.Option<Unlabeled>;
  /** The labels a repo renamed or deleted, by every name each had: no pin of them stands. */
  readonly labelChanged: ReadonlyArray<string>;
  /**
   * A person's word on a PR, for the agent's review: kept where the deployment runs reviews, a
   * fact as `pushed` is. Absent on the wire, as from a sender before it, it is none.
   */
  readonly replied: Option.Option<Reply>;
}

export interface DoorMessageEncoded {
  readonly delivery: string;
  readonly repoId: number;
  readonly repo: { readonly owner: string; readonly name: string };
  readonly installationId: number;
  readonly changes: ReadonlyArray<Change>;
  readonly pushed: Pushed | null;
  readonly labeled: Labeled | null;
  readonly forkLabeled: {
    readonly number: number;
    readonly label: string;
    readonly head: string;
    readonly at: number | null;
  } | null;
  readonly unlabeled: {
    readonly number: number;
    readonly label: string;
    readonly at: number | null;
  } | null;
  readonly labelChanged: ReadonlyArray<string>;
  readonly replied?: Reply | null;
}

/** `Reply` of `replyOf`, on the wire as it is in memory. */
export const ReplySchema: Schema.Codec<Reply, Reply> = Schema.Union([
  Schema.Struct({
    pr: PrNumber,
    by: Schema.String,
    kind: Schema.Literal("approved"),
    commit: Schema.String,
  }),
  Schema.Struct({
    pr: PrNumber,
    by: Schema.String,
    kind: Schema.Literal("changes_requested"),
    commit: Schema.String,
    note: Schema.String,
  }),
  Schema.Struct({ pr: PrNumber, by: Schema.String, kind: Schema.Literal("thread") }),
  Schema.Struct({ pr: PrNumber, by: Schema.String, kind: Schema.Literal("said") }),
]);

const Id = Schema.Int.check(Schema.isGreaterThan(0));

export const DoorMessage: Schema.Codec<DoorMessage, DoorMessageEncoded> = Schema.Struct({
  delivery: Schema.String,
  repoId: Id,
  repo: RepoName,
  installationId: Id,
  changes: Schema.Array(ChangeSchema),
  pushed: Schema.OptionFromNullOr(Schema.Struct({ number: PrNumber, head: Schema.String })),
  labeled: Schema.OptionFromNullOr(Schema.Struct({ number: PrNumber, label: Schema.String })),
  forkLabeled: Schema.OptionFromNullOr(
    Schema.Struct({
      number: PrNumber,
      label: Schema.String,
      head: Schema.String,
      at: Schema.OptionFromNullOr(Schema.Number),
    }),
  ),
  unlabeled: Schema.OptionFromNullOr(
    Schema.Struct({
      number: PrNumber,
      label: Schema.String,
      at: Schema.OptionFromNullOr(Schema.Number),
    }),
  ),
  labelChanged: Schema.Array(Schema.String),
  replied: Schema.OptionFromOptionalNullOr(ReplySchema, { onNoneEncoding: null }),
});

/** The queue's object did not take the message: unreachable, or it failed. */
export class DoorUnavailable extends Schema.TaggedError<DoorUnavailable>()("DoorUnavailable", {
  reason: Schema.String,
}) {}

export class QueueDoor extends Context.Service<
  QueueDoor,
  {
    /**
     * Hands the message to the queue of `message.repoId` and wakes it. Succeeds once the object
     * has taken it. The object must take a message for a repository it does not know, or under an
     * installation it does not run, without failing: a delivery never fails because a repository
     * is unknown. It acts on the repository only under `installationId`: a message for another
     * installation than the one it runs is a transfer, which it takes from Workspaces.
     */
    readonly deliver: (message: DoorMessage) => Effect.Effect<void, DoorUnavailable>;
  }
>()("@mergeloop/webhooks/QueueDoor") {}

/** How the recording door answers. */
export type DoorBehaviour = "take" | "fail" | "hang";

/**
 * A door for tests: it records each message it takes, after a round trip through its wire form,
 * and answers as `behaviour` is set.
 */
export const recordingDoor = () => {
  const sent: Array<DoorMessage> = [];
  const state = { behaviour: "take" as DoorBehaviour, calls: 0 };
  const encode = Schema.encodeSync(DoorMessage);
  const decode = Schema.decodeSync(DoorMessage);
  const layer = Layer.succeed(
    QueueDoor,
    QueueDoor.of({
      deliver: (message) => {
        state.calls++;
        switch (state.behaviour) {
          case "fail":
            return Effect.fail(new DoorUnavailable({ reason: "the object is away" }));
          case "hang":
            return Effect.never;
          case "take":
            return Effect.sync(() => {
              sent.push(decode(JSON.parse(JSON.stringify(encode(message)))));
            });
        }
      },
    }),
  );
  return {
    layer,
    sent,
    /** Every call, taken or not. */
    calls: () => state.calls,
    set: (behaviour: DoorBehaviour) => {
      state.behaviour = behaviour;
    },
  };
};
