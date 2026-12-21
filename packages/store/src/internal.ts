// Conversions between the store's SQLite columns and the domain's values, and the checks every
// method makes of its arguments. Internal.
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";
import { StoreError } from "./StoreError.ts";

/** Postgres `to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` of a unix-ms time. */
export const iso = (ms: number): string => new Date(ms).toISOString();

export const DAY_MS = 86_400_000;

/**
 * The largest record the store writes, as `rowFits` estimates it from above. A Durable Object's
 * SQLite refuses a value or record past 8 MiB ("8 MB" in
 * developers.cloudflare.com/durable-objects/platform/limits): measured by `@mergeloop/store/probe`
 * on workerd and on Cloudflare, a two-string row of 8,388,633 bytes (a record of 8,388,642 with
 * its header) is written and one byte more is `SQLITE_TOOBIG`.
 */
export const MAX_ROW_BYTES = 8 * 1024 * 1024;

/** Each table's columns, as the migrations' DDL declares them. A test holds them to it. */
export const TABLE_COLUMNS = {
  meta: ["key", "value"],
  lanes: ["trunk", "lane", "version"],
  events: ["seq", "pr", "at", "kind", "message", "effect_key"],
  exits: [
    "seq",
    "trunk",
    "pr",
    "outcome",
    "detail",
    "summary",
    "enqueued_at",
    "steps",
    "head",
    "at",
    "joined_seq",
  ],
  label_heads: ["pr", "label", "head_sha", "labelled_at"],
  heard_facts: ["gen", "pr", "kind", "label", "head", "note", "delivery", "heard_at"],
  heard_deliveries: ["delivery", "heard_at"],
  gh_repo: ["id", "changes", "changed_at", "pruned_below"],
  gh_repo_reads: ["part", "read", "read_at", "value"],
  gh_prs: ["number", "changes", "read", "node", "changed_at"],
  gh_values: ["key", "changes", "changed_at", "read", "read_at", "value"],
  gh_value_prefixes: ["prefix", "changed_at"],
  reviews: [
    "id",
    "number",
    "head_sha",
    "since_head",
    "diff_id",
    "status",
    "claim",
    "error",
    "refused",
    "ran_out",
    "attempts",
    "author_attempts",
    "summary",
    "asked",
    "answers",
    "answered_by",
    "note",
    "created_at",
    "updated_at",
    "claimed_at",
    "retry_at",
    "nudged_at",
    "asked_at",
    "answered_at",
    "post_due",
    "ends",
    "post_tried_at",
    "waiting_since",
    "post_begun",
    "post_ended",
    "post_owed_at",
    "post_round",
    "trunk",
  ],
  review_findings: ["review", "position", "finding"],
  review_attempts: [
    "review",
    "kind",
    "question",
    "attempt",
    "awaited_at",
    "concluded_at",
    "delivery",
    "conclusion_due",
    "conclusion_wait",
    "conclusion_next_at",
  ],
  review_questions: [
    "seq",
    "review",
    "position",
    "id",
    "finding",
    "question",
    "asked_by",
    "answer",
    "error",
    "asked_at",
    "reply_due",
    "reply_owed_at",
    "reply_tried_at",
    "reply_withdrew",
  ],
  wakeups: ["key", "at"],
  lane_runs: ["trunk", "run", "version"],
  stack_records: ["id", "version", "record", "settled"],
  jobs: [
    "id",
    "trunk",
    "pr",
    "spec",
    "started_at",
    "deadline",
    "started",
    "result",
    "finished_at",
    "asked",
  ],
  outbox: [
    "seq",
    "pr",
    "op",
    "replaces",
    "attempts",
    "next_at",
    "at",
    "decided",
    "delivered",
    "refused",
    "settled",
    "after_count",
    "claimed",
  ],
  label_reads: ["pr", "count", "at"],
  merged_recently: ["pr", "until"],
  fork_waits: ["pr", "since"],
  job_errors: ["trunk", "pr", "since", "spent"],
  prep_marks: ["pr", "kind", "head", "at", "why"],
  flakes: ["pr", "head", "kind", "at", "body"],
  sticky_comments: ["pr", "comment_id"],
} as const;

export type Table = keyof typeof TABLE_COLUMNS;
export type Column<T extends Table> = (typeof TABLE_COLUMNS)[T][number];

/**
 * What a record holds besides its text: the header's size, and for each column a serial type
 * (at most 9 bytes) and an integer (at most 8). Counting 8 spare bytes for every column, text
 * too, means a write that sets only integers, NULLs or status words of 8 bytes or fewer can never
 * take a row past the estimate it was written under: such writes need no check of their own.
 */
export const rowOverhead = (table: Table): number => 9 + 17 * TABLE_COLUMNS[table].length;

/**
 * Where a write lands on a row that may already exist: the row's text it keeps counts too. By
 * default every column the write does not set; `columns` names them instead, as when the row is
 * a copy of another.
 */
export interface Stored<T extends Table> {
  readonly where: Statement.Fragment;
  readonly columns?: ReadonlyArray<Column<T>>;
}

/**
 * Refuses a write whose record would pass `MAX_ROW_BYTES`, before it runs: the bytes of the text
 * it writes, the bytes of the text the row keeps (read from it), and `rowOverhead`. The one check
 * of a row's size; run it in the write's transaction, so nothing changes the row between.
 */
export const rowFits =
  (sql: SqlClient.SqlClient) =>
  <T extends Table>(
    table: T,
    written: Partial<Record<Column<T>, string | number | null>>,
    stored?: Stored<T>,
  ): Effect.Effect<void, StoreError | SqlError> =>
    Effect.gen(function* () {
      let bytes = rowOverhead(table);
      for (const v of Object.values(written) as ReadonlyArray<string | number | null>) {
        if (typeof v === "string") bytes += utf8Bytes(v);
      }
      if (stored !== undefined) {
        const set = new Set<string>(Object.keys(written));
        const kept = stored.columns ?? TABLE_COLUMNS[table].filter((c: string) => !set.has(c));
        if (kept.length > 0) {
          const sum = kept.map((c) => `coalesce(length(CAST(${c} AS BLOB)), 0)`).join(" + ");
          const [row] = yield* sql<{ bytes: number | null }>`SELECT max(${sql.literal(sum)})
            AS bytes FROM ${sql.literal(table)} WHERE ${stored.where}`;
          bytes += row?.bytes ?? 0;
        }
      }
      if (bytes > MAX_ROW_BYTES) {
        return yield* new StoreError({
          message: `a ${table} row of ${bytes} bytes passes the ${MAX_ROW_BYTES}-byte limit`,
          table,
          bytes,
        });
      }
    });

/**
 * Refuses a text longer than `max` UTF-8 bytes: for the columns the store caps so that what it
 * aggregates into one value on reading stays within the value limit.
 */
export const capped = (what: string, s: string, max: number): Effect.Effect<void, StoreError> => {
  const bytes = utf8Bytes(s);
  return bytes > max
    ? Effect.fail(
        new StoreError({
          message: `a ${what} of ${bytes} bytes passes its ${max}-byte cap`,
          bytes,
        }),
      )
    : Effect.void;
};

/** A column that may be SQL NULL. */
export const option = <A>(value: A | null | undefined): Option.Option<A> =>
  value === null || value === undefined ? Option.none() : Option.some(value);

/** An `Option` bound as a parameter: `None` is NULL. */
export const nullable = <A>(value: Option.Option<A>): A | null => Option.getOrNull(value);

/** A boolean bound as a parameter: SQLite has no boolean, and the tables check for 0 or 1. */
export const bit = (b: boolean): 0 | 1 => (b ? 1 : 0);

/**
 * Refuses an argument that is not an integer, or below `min`: SQLite would take `LIMIT -1` as no
 * limit, and a fraction fails only as a STRICT column's type error.
 */
export const integers = (
  args: Readonly<Record<string, number>>,
  min = Number.MIN_SAFE_INTEGER,
): Effect.Effect<void, StoreError> => {
  for (const [name, n] of Object.entries(args)) {
    if (!Number.isSafeInteger(n) || n < min) {
      return Effect.fail(
        new StoreError({ message: `${name} must be an integer of at least ${min}, not ${n}` }),
      );
    }
  }
  return Effect.void;
};

/** `now`, durations and limits: integers of at least 0. */
export const naturals = (args: Readonly<Record<string, number>>) => integers(args, 0);

/**
 * Refuses a cache key or prefix holding a NUL: SQLite's `length()` stops at one, so the prefix
 * comparison would go wrong. Keys are made of SHAs, branch names and numbers, and never hold one.
 */
export const noNul = (what: string, s: string): Effect.Effect<void, StoreError> =>
  s.includes("\u0000")
    ? Effect.fail(new StoreError({ message: `a ${what} may not hold a NUL character` }))
    : Effect.void;

/**
 * `s` cut to at most `max` UTF-8 bytes, on a whole code point, with `…` where it was cut: for a
 * text from outside, which the store keeps bounded rather than refuses.
 */
export const clipUtf8 = (s: string, max: number): string => {
  if (utf8Bytes(s) <= max) return s;
  const room = max - utf8Bytes("…");
  let out = "";
  let used = 0;
  for (const c of s) {
    const n = utf8Bytes(c);
    if (used + n > room) break;
    out += c;
    used += n;
  }
  return `${out}…`;
};

/** UTF-8 bytes of `s`, as SQLite stores it: a lone surrogate as U+FFFD, 3 bytes. */
export const utf8Bytes = (s: string): number => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    if (u < 0x80) n += 1;
    else if (u < 0x800) n += 2;
    else if (u >= 0xd800 && u < 0xdc00 && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
};

/** `JSON.stringify`, failing as a `StoreError` on what JSON cannot hold, as a `bigint`. */
export const stringify = (value: unknown, what: string): Effect.Effect<string, StoreError> =>
  Effect.try({
    try: () => JSON.stringify(value) ?? "null",
    catch: (cause) => new StoreError({ message: `${what} is not JSON`, cause }),
  });

/** JSON text, as the JSONB column held it. */
export const encodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, what: string) => {
  const encode = Schema.encodeEffect(schema);
  return (value: S["Type"]): Effect.Effect<string, StoreError> =>
    (encode(value) as Effect.Effect<unknown, unknown>).pipe(
      Effect.mapError((cause) => new StoreError({ message: `bad ${what}`, cause })),
      Effect.flatMap((encoded) => stringify(encoded, what)),
    );
};

/** A JSON column, decoded with the domain's schema. */
export const decodeJson = <S extends Schema.Codec<unknown, unknown>>(schema: S, what: string) => {
  const decode = Schema.decodeUnknownEffect(schema);
  return (text: string): Effect.Effect<S["Type"], StoreError> =>
    parseJson(text, what).pipe(
      Effect.flatMap((json) => decode(json)),
      Effect.mapError((cause) =>
        cause instanceof StoreError ? cause : new StoreError({ message: `bad ${what}`, cause }),
      ),
    ) as Effect.Effect<S["Type"], StoreError>;
};

/** A JSON column of any shape, as `serde_json::Value`. */
export const parseJson = (text: string, what: string): Effect.Effect<unknown, StoreError> =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new StoreError({ message: `${what} is not JSON`, cause }),
  });
