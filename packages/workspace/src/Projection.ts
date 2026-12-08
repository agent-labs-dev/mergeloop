// The writer repository objects call to project their history into the workspace database, for
// the dashboard and the API to read across repositories.
//
// The contract with the writer:
// - Every row names the installation the repository was in when the row was written: the row
//   belongs to that installation for good, whatever happens to the repository later.
// - Events and exits are keyed by the repository's own `seq`, and a replayed row changes nothing.
// - Lanes and review facts carry a `version` the writer keeps per repository, that only grows,
//   across a lane's deletion and re-creation too. A row lands only with a higher version than the
//   stored one; a deleted lane is a tombstone with its own version.
import { Lane, Review, ReviewStatus, Spend, Steps } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { bit, naturals, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { chunksOf, cutText, LIST_BYTES, MAX_VALUE_BYTES, rowFits } from "./internal.ts";

/** What the review statistics read of one finding. */
export const FindingFact = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  confidence: Schema.Number,
  lean: Review.Lean,
  asked: Schema.Boolean,
  sentBack: Schema.Boolean,
  withdrawn: Schema.Boolean,
  outcome: Schema.NullOr(Review.Outcome),
});
export type FindingFact = typeof FindingFact.Type;

/** A human's answer to a finding, as the statistics count it. */
export const AnswerFact = Schema.Literals(["fine", "change"]);
export type AnswerFact = typeof AnswerFact.Type;

export const FindingFacts = Schema.Array(FindingFact);
export const AnswerFacts = Schema.Record(Schema.String, AnswerFact);

/** `events.message` and `exits.detail` are cut to this many UTF-8 bytes, ending `CUT_MARKER`. */
export const TEXT_CAP = 16 * 1024;

interface Keyed {
  readonly installationId: number;
  readonly repoId: number;
}

/** A repository's event that tells of an agent run, under the object's own `seq`. */
export interface EventRow extends Keyed {
  readonly _tag: "Event";
  readonly seq: number;
  readonly pr: number;
  readonly at: number;
  readonly kind: string;
  readonly message: string;
}

/** A time a PR left a queue. */
export interface ExitRow extends Keyed {
  readonly _tag: "Exit";
  readonly seq: number;
  readonly trunk: string;
  readonly pr: number;
  readonly outcome: string;
  readonly detail: string;
  readonly summary: Lane.PrSummary;
  readonly enqueuedAt: Option.Option<number>;
  readonly steps: Option.Option<Steps.StepTimes>;
  readonly head: Option.Option<string>;
  readonly at: number;
}

/** A lane as its object saved it; `None` once deleted. */
export interface LaneRow extends Keyed {
  readonly _tag: "Lane";
  readonly trunk: string;
  readonly lane: Option.Option<Lane.Lane>;
  readonly version: number;
}

/** What the statistics read of one review. */
export interface ReviewRow extends Keyed {
  readonly _tag: "Review";
  readonly reviewId: number;
  readonly number: number;
  readonly status: ReviewStatus.ReviewStatus;
  readonly answered: boolean;
  readonly waitedSecs: Option.Option<number>;
  readonly findings: ReadonlyArray<FindingFact>;
  readonly answers: Readonly<Record<string, AnswerFact>>;
  readonly createdAt: number;
  readonly version: number;
}

export type ProjectionRow = EventRow | ExitRow | LaneRow | ReviewRow;

/** A row `apply` would not write, by its index in the rows given, and why. */
export interface Refused {
  readonly index: number;
  readonly reason: string;
}

export interface Applied {
  /** How many rows were written, or found already written. */
  readonly applied: number;
  readonly refused: ReadonlyArray<Refused>;
}

const toObject = <S extends Schema.Codec<unknown, unknown>>(schema: S, what: string) => {
  const encode = Schema.encodeUnknownEffect(schema);
  return (value: S["Type"]) =>
    (encode(value) as Effect.Effect<unknown, unknown>).pipe(Effect.mapError(() => `bad ${what}`));
};

const summaryObject = toObject(Lane.PrSummary, "PR summary");
const laneObject = toObject(Lane.Lane, "lane");
const findingsObject = toObject(FindingFacts, "findings");
const answersObject = toObject(AnswerFacts, "answers");

/** A row's encoding: its JSON (an array, read by position), for one statement of its kind. */
interface Encoded {
  readonly kind: "events" | "exits" | "steps" | "reviews";
  readonly json: string;
}

/** A lane's encoding: its header, and its entries as `[position, entry]` JSON. */
interface EncodedLane {
  readonly row: LaneRow;
  readonly header: string | null;
  readonly entries: ReadonlyArray<string>;
}

/** Fails with the reason unless `json`, as one bound value with its brackets, fits. */
const bindable = (json: string, what: string) => {
  const bytes = utf8Bytes(json) + 2;
  return bytes > MAX_VALUE_BYTES
    ? Effect.fail(`a ${what} of ${bytes} bytes as JSON passes the ${MAX_VALUE_BYTES}-byte limit`)
    : Effect.succeed(json);
};

const fits = (table: string, columns: number, texts: ReadonlyArray<string | null>) =>
  rowFits(table, columns, texts).pipe(Effect.mapError((e) => e.message));

const ids = (args: Readonly<Record<string, number>>) =>
  naturals(args).pipe(Effect.mapError((e) => e.message));

const STATUSES: ReadonlyArray<string> = ReviewStatus.ReviewStatus.literals;

/** The row's encoding, or why it is refused. */
const encode = (row: ProjectionRow): Effect.Effect<ReadonlyArray<Encoded> | EncodedLane, string> =>
  Effect.gen(function* () {
    yield* ids({ installationId: row.installationId, repoId: row.repoId });
    const key = [row.installationId, row.repoId];
    switch (row._tag) {
      case "Event": {
        yield* ids({ seq: row.seq, pr: row.pr, at: row.at });
        const message = cutText(row.message, TEXT_CAP);
        // Parsed from the whole message, before any cut.
        const spend = Option.getOrNull(Spend.parse(row.kind, row.message));
        const model = spend === null ? null : Option.getOrNull(spend.model);
        const effort = spend === null ? null : Option.getOrNull(spend.effort);
        yield* fits("events", 14, [row.kind, message, model, effort]);
        const json = yield* bindable(
          JSON.stringify([
            ...key,
            row.seq,
            row.pr,
            row.at,
            row.kind,
            message,
            spend?.task ?? null,
            spend === null ? null : bit(spend.done),
            spend?.turns ?? null,
            spend === null ? null : Option.getOrNull(spend.costUsd),
            model,
            effort,
          ]),
          "event",
        );
        return [{ kind: "events", json }];
      }
      case "Exit": {
        yield* ids({ seq: row.seq, pr: row.pr, at: row.at });
        if (Option.isSome(row.enqueuedAt)) yield* ids({ enqueuedAt: row.enqueuedAt.value });
        const steps = Option.getOrUndefined(row.steps);
        for (const [step, secs] of Object.entries(steps ?? {})) {
          if (Option.isNone(Steps.parse(step))) return yield* Effect.fail(`unknown step ${step}`);
          if (!Number.isFinite(secs)) return yield* Effect.fail(`step ${step} of ${secs} seconds`);
        }
        const summary = yield* summaryObject(row.summary);
        const detail = cutText(row.detail, TEXT_CAP);
        const author = Option.getOrNull(Option.map(row.summary.author, (p) => p.login));
        const duration = Option.getOrNull(Option.map(row.enqueuedAt, (e) => (row.at - e) / 1000));
        const head = Option.getOrNull(row.head);
        const stepsObject = steps === undefined ? null : { ...steps };
        yield* fits("exits", 15, [
          row.trunk,
          row.outcome,
          detail,
          JSON.stringify(summary),
          author,
          stepsObject === null ? null : JSON.stringify(stepsObject),
          head,
        ]);
        const json = yield* bindable(
          JSON.stringify([
            ...key,
            row.seq,
            row.trunk,
            row.pr,
            row.outcome,
            detail,
            summary,
            author,
            Option.getOrNull(row.enqueuedAt),
            duration,
            stepsObject,
            head,
            row.at,
          ]),
          "exit",
        );
        // Only a merged exit's steps are counted.
        const stepRows: Array<Encoded> = Steps.ALL.flatMap((step) => {
          const secs = steps?.[step];
          return secs === undefined || row.outcome !== "merged"
            ? []
            : [
                {
                  kind: "steps" as const,
                  json: JSON.stringify([...key, row.seq, step, secs, row.at, author]),
                },
              ];
        });
        return [{ kind: "exits", json }, ...stepRows];
      }
      case "Lane": {
        yield* ids({ version: row.version });
        yield* fits("lane_views", 5, [row.trunk]);
        if (Option.isNone(row.lane)) return { row, header: null, entries: [] };
        const { entries, ...header } = (yield* laneObject(row.lane.value)) as {
          entries: ReadonlyArray<unknown>;
        };
        const headerJson = JSON.stringify(header);
        yield* fits("lane_views", 5, [row.trunk, headerJson]);
        const encoded: Array<string> = [];
        for (const [position, entry] of entries.entries()) {
          const json = JSON.stringify([position, entry]);
          yield* fits("lane_entries", 6, [row.trunk, json]);
          encoded.push(yield* bindable(json, "lane entry"));
        }
        return { row, header: headerJson, entries: encoded };
      }
      case "Review": {
        yield* ids({ reviewId: row.reviewId, number: row.number, version: row.version });
        yield* ids({ createdAt: row.createdAt });
        if (Option.isSome(row.waitedSecs)) yield* ids({ waitedSecs: row.waitedSecs.value });
        if (!STATUSES.includes(row.status)) {
          return yield* Effect.fail(`unknown review status ${row.status}`);
        }
        const findings = yield* findingsObject(row.findings);
        const answers = yield* answersObject(row.answers);
        yield* fits("review_facts", 11, [
          row.status,
          JSON.stringify(findings),
          JSON.stringify(answers),
        ]);
        const json = yield* bindable(
          JSON.stringify([
            ...key,
            row.reviewId,
            row.number,
            row.status,
            bit(row.answered),
            Option.getOrNull(row.waitedSecs),
            findings,
            answers,
            row.createdAt,
            row.version,
          ]),
          "review",
        );
        return [{ kind: "reviews", json }];
      }
    }
  });

/** `json_extract(value, '$[0]'), …`: a JSON array's first `n` elements, as columns. */
const columns = (n: number) =>
  Array.from({ length: n }, (_, i) => `json_extract(value, '$[${i}]')`).join(", ");

export class Projection extends Context.Service<
  Projection,
  {
    /**
     * Checks each row, then writes every row that passed, of any kinds, in one batch: all of
     * them or none. A row that does not pass (a bad id, status or step time, a row past the size
     * limit) is returned with why, and keeps no other row from being written: a writer retrying
     * its outbox in order is never stuck behind it. Each statement binds at most `LIST_BYTES` of
     * rows (a larger row alone), so no batch passes the parameter limit however many it holds.
     */
    readonly apply: (rows: ReadonlyArray<ProjectionRow>) => Effect.Effect<Applied, StoreError>;
  }
>()("@mergeloop/workspace/Projection") {
  static readonly layer = Layer.effect(
    Projection,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      const chunks = (rows: ReadonlyArray<string>) =>
        chunksOf(rows, utf8Bytes, LIST_BYTES).map((run) => `[${run.join(",")}]`);

      const laneStatements = (l: EncodedLane): Array<Statement.Statement<object>> => {
        const { installationId, repoId, trunk, version } = l.row;
        const key = sql`installation_id = ${installationId} AND repo_id = ${repoId}
          AND trunk = ${trunk}`;
        const stored = sql`(SELECT version FROM lane_views WHERE ${key})`;
        return [
          sql`INSERT INTO lane_views (installation_id, repo_id, trunk, header, version)
            VALUES (${installationId}, ${repoId}, ${trunk}, ${l.header}, ${version})
            ON CONFLICT (installation_id, repo_id, trunk) DO UPDATE SET header = excluded.header,
              version = excluded.version
            WHERE excluded.version > lane_views.version`,
          sql`DELETE FROM lane_entries WHERE ${key} AND version <> ${stored}`,
          ...chunks(l.entries).map(
            (c) => sql`INSERT INTO lane_entries
                (installation_id, repo_id, trunk, position, version, entry)
              SELECT ${installationId}, ${repoId}, ${trunk}, json_extract(value, '$[0]'),
                ${version}, json_extract(value, '$[1]')
              FROM json_each(${c}) WHERE ${stored} = ${version}
              ON CONFLICT DO NOTHING`,
          ),
        ];
      };

      return Projection.of({
        apply: (rows) =>
          Effect.gen(function* () {
            const refused: Array<Refused> = [];
            const byKind = { events: [], exits: [], steps: [], reviews: [] } as Record<
              Encoded["kind"],
              Array<string>
            >;
            const lanes: Array<EncodedLane> = [];
            for (const [index, row] of rows.entries()) {
              const encoded = yield* Effect.result(encode(row));
              if (encoded._tag === "Failure") {
                refused.push({ index, reason: encoded.failure });
              } else if (Array.isArray(encoded.success)) {
                for (const e of encoded.success as ReadonlyArray<Encoded>)
                  byKind[e.kind].push(e.json);
              } else {
                lanes.push(encoded.success as EncodedLane);
              }
            }
            const statements: Array<Statement.Statement<object>> = [
              ...chunks(byKind.events).map(
                (c) => sql`INSERT INTO events (installation_id, repo_id, seq, pr, at, kind, message,
                    task, done, turns, cost_usd, model, effort)
                  SELECT ${sql.literal(columns(13))} FROM json_each(${c}) WHERE true
                  ON CONFLICT DO NOTHING`,
              ),
              ...chunks(byKind.exits).map(
                (c) => sql`INSERT INTO exits (installation_id, repo_id, seq, trunk, pr, outcome,
                    detail, summary, author_login, enqueued_at, duration_secs, steps, head, at)
                  SELECT ${sql.literal(columns(14))} FROM json_each(${c}) WHERE true
                  ON CONFLICT DO NOTHING`,
              ),
              ...chunks(byKind.steps).map(
                (c) => sql`INSERT INTO exit_steps
                    (installation_id, repo_id, seq, step, secs, at, author_login)
                  SELECT ${sql.literal(columns(7))} FROM json_each(${c}) WHERE true
                  ON CONFLICT DO NOTHING`,
              ),
              ...lanes.flatMap(laneStatements),
              ...chunks(byKind.reviews).map(
                (c) => sql`INSERT INTO review_facts (installation_id, repo_id, review_id, number,
                    status, answered, waited_secs, findings, answers, created_at, version)
                  SELECT ${sql.literal(columns(11))} FROM json_each(${c}) WHERE true
                  ON CONFLICT (installation_id, repo_id, review_id) DO UPDATE
                  SET number = excluded.number, status = excluded.status,
                    answered = excluded.answered, waited_secs = excluded.waited_secs,
                    findings = excluded.findings, answers = excluded.answers,
                    created_at = excluded.created_at, version = excluded.version
                  WHERE excluded.version > review_facts.version`,
              ),
            ];
            if (statements.length > 0) yield* batch.run(statements);
            return { applied: rows.length - refused.length, refused };
          }).pipe(wrap("apply projection")),
      });
    }),
  );
}
