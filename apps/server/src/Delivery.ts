// What a repository's object does with a message of the queue's door (`QueueDoor` of
// `@mergeloop/webhooks`): the object's side of the mount. The object is the repository's by
// GitHub's id; it marks each change in `ReadCache`, keeps the facts in `Heard` for the queue's
// loop to take, and wakes, all in one transaction (`deliver`).
//
// - A person's word on a PR (`replied`) goes to `Heard` too, for the agent's review to take, only
//   where the deployment runs reviews and the queue runs (`replies`), and for a PR reviewed here:
//   elsewhere nothing of it is kept, and the delivery is as it was before reviews heard replies.
// - The facts the queue acts on go to `Heard`; a fork's labelling, every unlabelling and a label
//   renamed or deleted are handed to the queue (`hand`, `Hosted.handOver`) in the same
//   transaction, so a delivery is applied whole or not at all. The queue alone writes its pins.
// - Applying a message twice changes nothing more: `Heard` records the delivery in the same
//   transaction, and a delivery it has applied is skipped whole. A message without a delivery id
//   is applied again: its marks only make the queue read once more, its facts are set, not added.
// - Nothing is lost to an eviction mid-apply: the transaction commits whole or not at all, the
//   wake's alarm with it, and a delivery not committed was answered 5xx, so GitHub sends it again.
// - The signature is the authority: a delivery GitHub signed, naming this repository's id, is
//   applied whatever installation it names. The installation the latest one named is kept
//   (`INSTALLATION`) as information only; the queue takes its installation from the workspace's
//   records, which discovery keeps true. A message naming another repository id is refused: only
//   a mount that addressed the wrong object sends one.
// - A message for a repository no queue runs leaves a small object (its marks, its facts, a few
//   `meta` rows: about 160 KiB of SQLite, measured idle), kept as long as Cloudflare keeps it.
//   Nothing deletes it: a deletion that raced a delivery would lose what GitHub was told was taken.

import * as Store from "@mergeloop/store";
import type { DoorMessage } from "@mergeloop/webhooks";
import { DoorMessage as DoorMessageSchema } from "@mergeloop/webhooks";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { nextAlarm, QUEUE_KEY, TICK_AFTER_MS, WOKE_AT } from "./QueueStore.ts";

/**
 * The `meta` rows the door's messages set: the object's repository, and, as information only, the
 * installation the latest delivery named.
 */
export const REPO_ID = "door.repo_id";
export const INSTALLATION = "door.installation";

/** The repository's name as the latest delivery named it, `owner/name`: what its queue acts on. */
export const REPO_NAME = "door.repo";

/** What the object did with a message. */
export type Applied =
  | { readonly outcome: "applied" }
  /** Its delivery was applied here already: nothing done. */
  | { readonly outcome: "duplicate" }
  /** It names another repository than the object holds: nothing done. */
  | { readonly outcome: "refused"; readonly reason: string };

/** The object's alarm, as the delivery reads and sets it: inside the store's transaction. */
export interface DoorAlarm<R> {
  readonly get: Effect.Effect<number | null, Store.StoreError, R>;
  readonly set: (at: number) => Effect.Effect<void, Store.StoreError, R>;
}

/**
 * The facts of a message the queue acts on, as `Heard` keeps them, and its reply where `replies`
 * says the review takes one.
 */
export const factsOf = (m: DoorMessage, replies: boolean): ReadonlyArray<Store.Fact> => [
  ...Option.toArray(
    Option.map(m.pushed, (p) => ({ kind: "pushed" as const, pr: p.number, head: p.head })),
  ),
  ...Option.toArray(
    Option.map(m.labeled, (l) => ({ kind: "labeled" as const, pr: l.number, label: l.label })),
  ),
  ...(replies ? Option.toArray(m.replied) : []),
];

/**
 * `message` applied at `now`, with no transaction of its own: `deliver` runs it in one. Exported
 * for the tests, which show what it does without one.
 */
export const applyMessage = <R>(
  message: DoorMessage,
  now: number,
  alarm: DoorAlarm<R>,
  replies = false,
) =>
  Effect.gen(function* () {
    const store = yield* Store.RepoStore;
    const cache = yield* Store.ReadCache;
    const heard = yield* Store.Heard;
    const repoId = yield* store.meta(REPO_ID);
    if (Option.isSome(repoId) && repoId.value !== String(message.repoId)) {
      return {
        outcome: "refused",
        reason: `the object holds repository ${repoId.value}`,
      } satisfies Applied;
    }
    if (yield* heard.applied(message.delivery)) return { outcome: "duplicate" } satisfies Applied;
    if (Option.isNone(repoId)) yield* store.setMeta(REPO_ID, String(message.repoId));
    // Information only: the installation the latest delivery named.
    yield* store.setMeta(INSTALLATION, String(message.installationId));
    yield* store.setMeta(REPO_NAME, `${message.repo.owner}/${message.repo.name}`);
    for (const change of message.changes) yield* cache.githubChanged(change, now);
    yield* heard.keep(message.delivery, factsOf(message, replies), now);
    yield* store.setMeta(WOKE_AT, String(now));
    // The wake: an alarm for the queue that holds the object, and none where none does, which
    // would only fire and find nothing to do.
    if (Option.isSome(yield* store.meta(QUEUE_KEY))) {
      const pending = yield* alarm.get;
      const at = nextAlarm(pending, now + TICK_AFTER_MS);
      if (at !== pending) yield* alarm.set(at);
    }
    return { outcome: "applied" } satisfies Applied;
  });

const decode = Schema.decodeUnknownEffect(DoorMessageSchema);

/**
 * The object's `deliver`: the message, as it crossed the RPC, decoded and applied in one
 * transaction at the time read once here, handed to the queue (`hand`) in it, and the queue's
 * alarm set (`rearm`) in it, for a delivery applied before as well. Its reply is kept only where
 * `replies` says the deployment runs reviews. A refusal is logged.
 */
export const deliver = <R, R2, R3>(
  store: Store.RepoStore["Service"],
  alarm: DoorAlarm<R>,
  encoded: unknown,
  hand: (message: DoorMessage) => Effect.Effect<void, Store.StoreError, R2>,
  rearm: Effect.Effect<void, Store.StoreError, R3>,
  replies = false,
) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const message = yield* Effect.mapError(
      decode(encoded),
      (cause) => new Store.StoreError({ message: "a door message that does not decode", cause }),
    );
    const applied = yield* store.transaction(
      Effect.gen(function* () {
        const outcome = yield* applyMessage(message, now, alarm, replies);
        if (outcome.outcome === "applied") yield* hand(message);
        // Applied now or before: the queue's alarm is set with the facts, or found set.
        if (outcome.outcome !== "refused") yield* rearm;
        return outcome;
      }),
    );
    if (applied.outcome === "refused") {
      yield* Effect.logWarning("a delivery for another repository refused").pipe(
        Effect.annotateLogs({
          delivery: message.delivery,
          repoId: message.repoId,
          installationId: message.installationId,
          reason: applied.reason,
        }),
      );
    }
    return applied;
  });

/** What the object holds of the door's messages, for the dev route and the tests. */
export interface DoorView {
  readonly repoId: string | null;
  readonly installation: string | null;
  readonly wokeAt: number | null;
  readonly alarmAt: number | null;
  /** The change marks: how many times each was marked. */
  readonly marks: {
    readonly repo: number;
    readonly prs: ReadonlyArray<readonly [number, number]>;
    readonly values: ReadonlyArray<readonly [string, number]>;
    readonly prefixes: ReadonlyArray<string>;
  };
  readonly facts: ReadonlyArray<Store.KeptFact>;
  /** Each fork PR's head when a label went on it: `[pr, label, head]`. */
  readonly forkHeads: ReadonlyArray<readonly [number, string, string]>;
}

/** The door's state in the object. */
export const view = <R>(alarm: DoorAlarm<R>) =>
  Effect.gen(function* () {
    const store = yield* Store.RepoStore;
    const heard = yield* Store.Heard;
    const sql = yield* SqlClient.SqlClient;
    const meta = (key: string) => Effect.map(store.meta(key), Option.getOrNull);
    const num = (key: string) => Effect.map(meta(key), (v) => (v === null ? null : Number(v)));
    const [repo] = yield* sql<{ changes: number }>`SELECT changes FROM gh_repo`;
    const prs = yield* sql<{ number: number; changes: number }>`SELECT number, changes
      FROM gh_prs ORDER BY number`;
    const values = yield* sql<{ key: string; changes: number }>`SELECT key, changes
      FROM gh_values ORDER BY key`;
    const prefixes = yield* sql<{ prefix: string }>`SELECT prefix FROM gh_value_prefixes
      ORDER BY prefix`;
    return {
      repoId: yield* meta(REPO_ID),
      installation: yield* meta(INSTALLATION),
      wokeAt: yield* num(WOKE_AT),
      alarmAt: yield* alarm.get,
      marks: {
        repo: repo?.changes ?? 0,
        prs: prs.map((p) => [p.number, p.changes] as const),
        values: values.map((v) => [v.key, v.changes] as const),
        prefixes: prefixes.map((p) => p.prefix),
      },
      facts: yield* heard.all,
      forkHeads: (yield* sql<{ pr: number; label: string; head_sha: string }>`SELECT pr, label,
        head_sha FROM label_heads ORDER BY pr, label`).map(
        (r) => [r.pr, r.label, r.head_sha] as const,
      ),
    } satisfies DoorView;
  }).pipe(Effect.mapError((cause) => new Store.StoreError({ message: "read the door", cause })));
