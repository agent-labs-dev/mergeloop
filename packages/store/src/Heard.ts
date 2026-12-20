// What the repo's webhook deliveries left for its queue to take: the facts a delivery states of a
// PR that the queue acts on (`pushed`, `labeled` of `@mergeloop/webhooks`' `QueueDoor`), a
// person's word on a PR for the agent's review to take (`replied`: `REPLY_KINDS`), and which
// deliveries were applied already. The change marks a delivery makes are `ReadCache`'s; a fork
// PR's head when a label went on it is `RepoStore`'s `label_heads`, as in the Rust, where nothing
// of these evicts it: the queue cannot read it back from GitHub.
//
// Applying a delivery twice changes nothing more: a delivery applied here is recorded with its
// facts, in the same transaction, and `applied` says so of a redelivery, which the caller then
// skips whole.
//
// Each fact has a generation (`gen`), from a sequence that never gives a number twice: every new
// delivery for a PR, kind and label replaces its fact under a new one, whatever it says, so a
// label removed and put on again, or a head that went A, B, A, is a new fact. The queue reads
// facts with their generations and `clear` drops a fact only at the generation it read.
//
// A reply is kept only for a PR whose latest review may be answered, at most `MAX_REPLIES_PER_PR` of each
// kind on a PR, so a PR's replies never make room on another, and is read by its PR.
//
// Bounded: at most `MAX_FACTS` facts of each kind, so one kind never makes room for another, and
// `MAX_DELIVERIES` deliveries, the oldest dropped past that; a fact the queue has not taken in
// `FACT_KEEP_MS` is dropped, its PR long gone or the queue long off; a delivery is kept
// `DELIVERY_KEEP_MS`, as long as GitHub keeps one to send again. Every `keep` prunes, so the
// tables never pass their bounds.
import type { PrNumber } from "@mergeloop/core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { capped, DAY_MS, integers, naturals, utf8Bytes } from "./internal.ts";
import { type StoreError, wrap } from "./StoreError.ts";

/** The most facts of one kind kept: a few per PR of a busy repo's open PRs. */
export const MAX_FACTS = 1_000;

/** How long a fact the queue has not taken is kept. */
export const FACT_KEEP_MS = 30 * DAY_MS;

/**
 * How long a reply the review has not taken is kept: a day, so one whose reads keep failing is
 * dropped by the review's own wake (`expireReplies`), no webhook needed.
 */
export const REPLY_KEEP_MS = DAY_MS;

/** The most deliveries kept as applied. */
export const MAX_DELIVERIES = 1_000;

/** How long a delivery is kept as applied: GitHub keeps a delivery, to send again, three days. */
export const DELIVERY_KEEP_MS = 3 * DAY_MS;

/**
 * The longest delivery id kept, in bytes. GitHub's are 36-character GUIDs; the header is not
 * signed, so a longer one is no id of GitHub's, and is treated as none: never skipped.
 */
export const MAX_DELIVERY_ID = 128;

/** The longest label and head kept, in bytes: `CAPS.label` and `CAPS.sha` of the payload. */
export const MAX_LABEL = 1_024;
export const MAX_HEAD = 256;

/** The longest note kept, in bytes: the door's 4,000 characters, at most 4 bytes each. */
export const MAX_NOTE = 16_000;

/** A person's word on a PR, for the agent's review: kinds of fact of their own. */
export const REPLY_KINDS = ["approved", "changes_requested", "thread", "said"] as const;

/**
 * The states of a PR's latest review a reply in a thread is kept for, as the Rust's `heard` acts:
 * one that waits on a human (`asks`, `failed`), or that sent findings back (`changes`). Every
 * other is running, answered or ended for good, and a reply to it is dropped as it comes.
 */
export const ANSWERABLE: ReadonlyArray<string> = ["asks", "failed", "changes"];

/**
 * The states a review of the PR, or something said on it, is kept for: only one that waits on a
 * human. Kept under a review that sent findings back, it could answer a later review of the PR
 * that asked after it was given.
 */
export const ASKING: ReadonlyArray<string> = ["asks", "failed"];

/** The kinds of fact the queue takes. */
export const QUEUE_KINDS = ["pushed", "labeled"] as const;

/** The kinds of fact, each kept within `MAX_FACTS` of its own. */
export const KINDS = [...QUEUE_KINDS, ...REPLY_KINDS] as const;

/**
 * The most replies of one kind kept on one PR, the oldest of that PR's dropped past it: a few
 * dozen people on a PR, and no PR's replies make room on another.
 */
export const MAX_REPLIES_PER_PR = 50;

/** A fact a delivery stated of a PR. */
export type Fact =
  /**
   * PR `pr` was pushed to, at `head`. A hint: deliveries come in no order, so an older push can
   * replace a newer one. The queue checks it against its own read of the PR, never takes `head`
   * as the PR's head.
   */
  | { readonly kind: "pushed"; readonly pr: PrNumber; readonly head: string }
  /** `label` went on open PR `pr`. */
  | { readonly kind: "labeled"; readonly pr: PrNumber; readonly label: string }
  | Replied;

/**
 * A person's word on PR `pr`, by `by`'s login: a review approving it, or asking for changes with
 * `note`, of `commit`; a thread replied in, resolved or unresolved; or something said. One kept
 * per PR, kind and person, the latest heard.
 */
export type Replied = { readonly pr: PrNumber; readonly by: string } & (
  | { readonly kind: "approved"; readonly commit: string }
  | { readonly kind: "changes_requested"; readonly commit: string; readonly note: string }
  | { readonly kind: "thread" }
  | { readonly kind: "said" }
);

/** A reply as kept: as `KeptFact`, its fact a reply. */
export interface KeptReply {
  readonly fact: Replied;
  readonly gen: number;
  readonly delivery: string;
  readonly heardAt: number;
}

/** A fact as kept: its generation, the delivery that stated it, and when it was heard. */
export interface KeptFact {
  readonly fact: Fact;
  /** Raised by every new delivery for its PR, kind and label; `clear` drops it only at this. */
  readonly gen: number;
  readonly delivery: string;
  readonly heardAt: number;
}

type Row = {
  gen: number;
  pr: number;
  kind: Fact["kind"];
  label: string;
  head: string;
  note: string;
  delivery: string;
  heard_at: number;
};

/** A fact's columns: a reply's person in `label`, its commit in `head`, its note in `note`. */
const columns = (f: Fact) => {
  switch (f.kind) {
    case "pushed":
      return { pr: f.pr, kind: f.kind, label: "", head: f.head, note: "" };
    case "labeled":
      return { pr: f.pr, kind: f.kind, label: f.label, head: "", note: "" };
    case "approved":
      return { pr: f.pr, kind: f.kind, label: f.by, head: f.commit, note: "" };
    case "changes_requested":
      return { pr: f.pr, kind: f.kind, label: f.by, head: f.commit, note: f.note };
    case "thread":
    case "said":
      return { pr: f.pr, kind: f.kind, label: f.by, head: "", note: "" };
  }
};

const factOf = (r: Row): Fact => {
  switch (r.kind) {
    case "pushed":
      return { kind: "pushed", pr: r.pr, head: r.head };
    case "labeled":
      return { kind: "labeled", pr: r.pr, label: r.label };
    case "approved":
      return { kind: "approved", pr: r.pr, by: r.label, commit: r.head };
    case "changes_requested":
      return { kind: "changes_requested", pr: r.pr, by: r.label, commit: r.head, note: r.note };
    case "thread":
    case "said":
      return { kind: r.kind, pr: r.pr, by: r.label };
  }
};

const isReply = (f: Fact): f is Replied => f.kind !== "pushed" && f.kind !== "labeled";

const kept = (r: Row): KeptFact => ({
  fact: factOf(r),
  gen: r.gen,
  delivery: r.delivery,
  heardAt: r.heard_at,
});

/** The delivery id a delivery is known by here: `""`, none, for one past `MAX_DELIVERY_ID`. */
export const deliveryKey = (delivery: string): string =>
  utf8Bytes(delivery) > MAX_DELIVERY_ID || delivery.includes("\u0000") ? "" : delivery;

export class Heard extends Context.Service<
  Heard,
  {
    /** Whether `delivery` was applied here already. A delivery without an id never was. */
    readonly applied: (delivery: string) => Effect.Effect<boolean, StoreError>;
    /**
     * Keeps `facts`, records `delivery` as applied, and prunes, in one transaction: run it in
     * the transaction that applies the delivery's change marks.
     */
    readonly keep: (
      delivery: string,
      facts: ReadonlyArray<Fact>,
      now: number,
    ) => Effect.Effect<void, StoreError>;
    /**
     * The queue's facts kept (`QUEUE_KINDS`), in the order heard: what the queue takes. A
     * `pushed` fact is a hint to check against the queue's own read of the PR (`Fact`).
     */
    readonly facts: Effect.Effect<ReadonlyArray<KeptFact>, StoreError>;
    /** Every fact kept, of every kind, in the order heard: for a view of what was heard. */
    readonly all: Effect.Effect<ReadonlyArray<KeptFact>, StoreError>;
    /**
     * PR `pr`'s replies kept, in the order heard, at most `MAX_REPLIES_PER_PR` of each kind:
     * what the agent's review of it takes, and drops by `clear` once it has acted on them.
     */
    readonly replies: (pr: PrNumber) => Effect.Effect<ReadonlyArray<KeptReply>, StoreError>;
    /** The PRs with replies kept, the earliest heard first, at most `limit`. */
    readonly replied: (limit: number) => Effect.Effect<ReadonlyArray<PrNumber>, StoreError>;
    /** Drops every reply heard `REPLY_KEEP_MS` before `now` or longer: how many it dropped. */
    readonly expireReplies: (now: number) => Effect.Effect<number, StoreError>;
    /**
     * Drops each of `taken` that is still at the generation it was read at: a fact heard again
     * since stays, for the queue's next take. How many it dropped.
     */
    readonly clear: (taken: ReadonlyArray<KeptFact>) => Effect.Effect<number, StoreError>;
  }
>()("@mergeloop/store/Heard") {
  static readonly layer = Layer.effect(
    Heard,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      // A reply's kinds are pruned only by a delivery that kept one, so where none is kept,
      // nothing of them is touched.
      const prune = (now: number, replied: ReadonlyArray<Replied["kind"]>) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM heard_facts WHERE heard_at < ${now - FACT_KEEP_MS}`;
          for (const kind of [...QUEUE_KINDS, ...replied]) {
            yield* sql`DELETE FROM heard_facts WHERE gen IN (SELECT gen FROM heard_facts
              WHERE kind = ${kind} ORDER BY gen DESC LIMIT -1 OFFSET ${MAX_FACTS})`;
          }
          yield* sql`DELETE FROM heard_deliveries WHERE heard_at < ${now - DELIVERY_KEEP_MS}`;
          yield* sql`DELETE FROM heard_deliveries WHERE rowid IN (SELECT rowid FROM heard_deliveries
            ORDER BY heard_at DESC, rowid DESC LIMIT -1 OFFSET ${MAX_DELIVERIES})`;
        });

      return Heard.of({
        applied: (delivery) => {
          const key = deliveryKey(delivery);
          return key === ""
            ? Effect.succeed(false)
            : sql<{ n: number }>`SELECT count(*) AS n FROM heard_deliveries
                WHERE delivery = ${key}`.pipe(
                Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
                wrap("read whether a delivery was applied"),
              );
        },

        keep: (delivery, facts, now) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            for (const f of facts) {
              const c = columns(f);
              yield* integers({ pr: c.pr }, 1);
              yield* capped("label", c.label, MAX_LABEL);
              yield* capped("head", c.head, MAX_HEAD);
              yield* capped("note", c.note, MAX_NOTE);
            }
            const replied: Array<Replied["kind"]> = [];
            const key = deliveryKey(delivery);
            yield* sql.withTransaction(
              Effect.gen(function* () {
                if (key !== "") {
                  yield* sql`INSERT INTO heard_deliveries (delivery, heard_at)
                    VALUES (${key}, ${now}) ON CONFLICT (delivery) DO NOTHING`;
                }
                for (const f of facts) {
                  const c = columns(f);
                  // A reply is kept only for a PR whose latest review may still be answered by it
                  // (`ANSWERABLE` for a thread's, `ASKING` for the rest): only the agent's review
                  // takes one, and a word on any other PR, as one long reviewed, is none of the
                  // object's to hold.
                  if (isReply(f)) {
                    const [latest] = yield* sql<{ status: string }>`SELECT status FROM reviews
                      WHERE number = ${c.pr} ORDER BY id DESC LIMIT 1`;
                    const keeps = f.kind === "thread" ? ANSWERABLE : ASKING;
                    if (latest === undefined || !keeps.includes(latest.status)) continue;
                  }
                  // A new row, so a new generation: the one before it of its key goes.
                  yield* sql`DELETE FROM heard_facts
                    WHERE pr = ${c.pr} AND kind = ${c.kind} AND label = ${c.label}`;
                  if (isReply(f)) {
                    yield* sql`INSERT INTO heard_facts
                      (pr, kind, label, head, note, delivery, heard_at)
                      VALUES (${c.pr}, ${c.kind}, ${c.label}, ${c.head}, ${c.note}, ${key},
                        ${now})`;
                    yield* sql`DELETE FROM heard_facts WHERE gen IN (SELECT gen FROM heard_facts
                      WHERE pr = ${c.pr} AND kind = ${c.kind}
                      ORDER BY gen DESC LIMIT -1 OFFSET ${MAX_REPLIES_PER_PR})`;
                    if (!replied.includes(f.kind)) replied.push(f.kind);
                  } else {
                    yield* sql`INSERT INTO heard_facts (pr, kind, label, head, delivery, heard_at)
                    VALUES (${c.pr}, ${c.kind}, ${c.label}, ${c.head}, ${key}, ${now})`;
                  }
                }
                yield* prune(now, replied);
              }),
            );
          }).pipe(wrap("keep what a delivery stated")),

        facts: sql<Row>`SELECT gen, pr, kind, label, head, note, delivery, heard_at
          FROM heard_facts WHERE kind IN ${sql.in(QUEUE_KINDS)} ORDER BY gen`.pipe(
          Effect.map((rows) => rows.map(kept)),
          wrap("read the facts heard"),
        ),

        all: sql<Row>`SELECT gen, pr, kind, label, head, note, delivery, heard_at
          FROM heard_facts ORDER BY gen`.pipe(
          Effect.map((rows) => rows.map(kept)),
          wrap("read everything heard"),
        ),

        replies: (pr) =>
          integers({ pr }, 1).pipe(
            Effect.andThen(
              sql<Row>`SELECT gen, pr, kind, label, head, note, delivery, heard_at
                FROM heard_facts WHERE pr = ${pr} AND kind IN ${sql.in(REPLY_KINDS)}
                ORDER BY gen`,
            ),
            Effect.map((rows) => rows.map((r) => kept(r) as KeptReply)),
            wrap("read the replies heard"),
          ),

        replied: (limit) =>
          integers({ limit }, 1).pipe(
            Effect.andThen(
              sql<{ pr: number }>`SELECT pr FROM heard_facts WHERE kind IN ${sql.in(REPLY_KINDS)}
                GROUP BY pr ORDER BY min(gen) LIMIT ${limit}`,
            ),
            Effect.map((rows) => rows.map((r) => r.pr as PrNumber)),
            wrap("read the PRs replied on"),
          ),

        expireReplies: (now) =>
          naturals({ now }).pipe(
            Effect.andThen(
              sql`DELETE FROM heard_facts WHERE kind IN ${sql.in(REPLY_KINDS)}
                AND heard_at <= ${now - REPLY_KEEP_MS} RETURNING gen`,
            ),
            Effect.map((rows) => rows.length),
            wrap("drop the replies kept too long"),
          ),

        clear: (taken) =>
          sql
            .withTransaction(
              Effect.gen(function* () {
                let dropped = 0;
                for (const t of taken) {
                  yield* integers({ gen: t.gen }, 1);
                  const gone = yield* sql`DELETE FROM heard_facts WHERE gen = ${t.gen}
                    RETURNING gen`;
                  dropped += gone.length;
                }
                return dropped;
              }),
            )
            .pipe(wrap("clear the facts taken")),
      });
    }),
  );
}
