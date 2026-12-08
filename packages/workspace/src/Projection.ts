// The writer repository objects call to project their history into the workspace database, for
// the dashboard and the API to read across repositories. Every row is idempotent on its key: a
// replayed write changes nothing. Lanes and review facts land only with a higher version.
import { Lane, Review, type ReviewStatus, Steps } from "@mergeloop/core";
import { StoreError, wrap } from "@mergeloop/store/errors";
import { bit, encodeJson, naturals, stringify, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { chunksOf, MAX_VALUE_BYTES, rowFits } from "./internal.ts";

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

/** A repository's event that tells of an agent run, under the object's own `seq`. */
export interface EventRow {
  readonly _tag: "Event";
  readonly repoId: number;
  readonly seq: number;
  readonly pr: number;
  readonly at: number;
  readonly kind: string;
  readonly message: string;
}

/** A time a PR left a queue. */
export interface ExitRow {
  readonly _tag: "Exit";
  readonly repoId: number;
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

/** A lane as its object saved it; `None` once deleted. `version` only grows, across deletes. */
export interface LaneRow {
  readonly _tag: "Lane";
  readonly repoId: number;
  readonly trunk: string;
  readonly lane: Option.Option<Lane.Lane>;
  readonly version: number;
}

/** What the statistics read of one review. `version` only grows. */
export interface ReviewRow {
  readonly _tag: "Review";
  readonly repoId: number;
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

/** How many bytes of rows one statement binds, as one JSON value: half the value limit. */
export const CHUNK_BYTES = MAX_VALUE_BYTES / 2;

const encodeSummary = encodeJson(Lane.PrSummary, "PR summary");
const encodeLane = encodeJson(Lane.Lane, "lane");
const encodeFindings = encodeJson(FindingFacts, "findings");
const encodeAnswers = encodeJson(AnswerFacts, "answers");

/** Each kind's rows, as the JSON arrays its statement reads by position. */
interface Encoded {
  readonly events: Array<string>;
  readonly exits: Array<string>;
  readonly steps: Array<string>;
  readonly lanes: Array<string>;
  readonly reviews: Array<string>;
}

const json = (row: ReadonlyArray<unknown>, what: string) =>
  Effect.flatMap(stringify(row, what), (text) => {
    const bytes = utf8Bytes(text);
    return bytes > MAX_VALUE_BYTES
      ? Effect.fail(
          new StoreError({
            message: `a ${what} of ${bytes} bytes as JSON passes the ${MAX_VALUE_BYTES}-byte limit`,
            table: what,
            bytes,
          }),
        )
      : Effect.succeed(text);
  });

const encode = (rows: ReadonlyArray<ProjectionRow>): Effect.Effect<Encoded, StoreError> =>
  Effect.gen(function* () {
    const out: Encoded = { events: [], exits: [], steps: [], lanes: [], reviews: [] };
    for (const row of rows) {
      yield* naturals({ repoId: row.repoId });
      switch (row._tag) {
        case "Event": {
          yield* naturals({ seq: row.seq, pr: row.pr, at: row.at });
          yield* rowFits("events", 6, [row.kind, row.message]);
          out.events.push(
            yield* json([row.repoId, row.seq, row.pr, row.at, row.kind, row.message], "events"),
          );
          break;
        }
        case "Exit": {
          yield* naturals({ seq: row.seq, pr: row.pr, at: row.at });
          if (Option.isSome(row.enqueuedAt)) yield* naturals({ enqueuedAt: row.enqueuedAt.value });
          const summary = yield* encodeSummary(row.summary);
          const steps = Option.match(row.steps, { onNone: () => null, onSome: Steps.toJson });
          const author = Option.match(row.summary.author, {
            onNone: () => null,
            onSome: (p) => p.login,
          });
          const duration = Option.match(row.enqueuedAt, {
            onNone: () => null,
            onSome: (e) => (row.at - e) / 1000,
          });
          const head = Option.getOrNull(row.head);
          yield* rowFits("exits", 13, [
            row.trunk,
            row.outcome,
            row.detail,
            summary,
            author,
            steps,
            head,
          ]);
          out.exits.push(
            yield* json(
              [
                row.repoId,
                row.seq,
                row.trunk,
                row.pr,
                row.outcome,
                row.detail,
                summary,
                author,
                Option.getOrNull(row.enqueuedAt),
                duration,
                steps,
                head,
                row.at,
              ],
              "exits",
            ),
          );
          for (const step of Steps.ALL) {
            const secs = Option.isSome(row.steps) ? row.steps.value[step] : undefined;
            if (secs !== undefined)
              out.steps.push(JSON.stringify([row.repoId, row.seq, step, secs]));
          }
          break;
        }
        case "Lane": {
          yield* naturals({ version: row.version });
          const lane = Option.isSome(row.lane) ? yield* encodeLane(row.lane.value) : null;
          yield* rowFits("lane_views", 4, [row.trunk, lane]);
          out.lanes.push(yield* json([row.repoId, row.trunk, lane, row.version], "lane_views"));
          break;
        }
        case "Review": {
          yield* naturals({ reviewId: row.reviewId, number: row.number, version: row.version });
          yield* naturals({ createdAt: row.createdAt });
          if (Option.isSome(row.waitedSecs)) yield* naturals({ waitedSecs: row.waitedSecs.value });
          const findings = yield* encodeFindings(row.findings);
          const answers = yield* encodeAnswers(row.answers);
          yield* rowFits("review_facts", 10, [row.status, findings, answers]);
          out.reviews.push(
            yield* json(
              [
                row.repoId,
                row.reviewId,
                row.number,
                row.status,
                bit(row.answered),
                Option.getOrNull(row.waitedSecs),
                findings,
                answers,
                row.createdAt,
                row.version,
              ],
              "review_facts",
            ),
          );
          break;
        }
      }
    }
    return out;
  });

/** `json_extract(value, '$[0]'), …`: a JSON array's first `n` elements, as columns. */
const columns = (n: number) =>
  Array.from({ length: n }, (_, i) => `json_extract(value, '$[${i}]')`).join(", ");

export class Projection extends Context.Service<
  Projection,
  {
    /**
     * Writes the rows, of any kinds, in one batch: all or none. Each statement binds one JSON
     * value of at most `CHUNK_BYTES` (a row larger runs alone), so no batch passes the parameter
     * limit however many rows it holds.
     */
    readonly apply: (rows: ReadonlyArray<ProjectionRow>) => Effect.Effect<void, StoreError>;
  }
>()("@mergeloop/workspace/Projection") {
  static readonly layer = Layer.effect(
    Projection,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      const chunks = (rows: ReadonlyArray<string>) =>
        chunksOf(rows, utf8Bytes, CHUNK_BYTES).map((run) => `[${run.join(",")}]`);
      return Projection.of({
        apply: (rows) =>
          Effect.gen(function* () {
            const e = yield* encode(rows);
            const statements = [
              ...chunks(e.events).map(
                (c) => sql`INSERT INTO events (repo_id, seq, pr, at, kind, message)
                  SELECT ${sql.literal(columns(6))} FROM json_each(${c}) WHERE true
                  ON CONFLICT DO NOTHING`,
              ),
              ...chunks(e.exits).map(
                (c) => sql`INSERT INTO exits (repo_id, seq, trunk, pr, outcome, detail, summary,
                    author_login, enqueued_at, duration_secs, steps, head, at)
                  SELECT ${sql.literal(columns(13))} FROM json_each(${c}) WHERE true
                  ON CONFLICT DO NOTHING`,
              ),
              ...chunks(e.steps).map(
                (c) => sql`INSERT INTO exit_steps (repo_id, seq, step, secs)
                  SELECT ${sql.literal(columns(4))} FROM json_each(${c}) WHERE true
                  ON CONFLICT DO NOTHING`,
              ),
              ...chunks(e.lanes).map(
                (c) => sql`INSERT INTO lane_views (repo_id, trunk, lane, version)
                  SELECT ${sql.literal(columns(4))} FROM json_each(${c}) WHERE true
                  ON CONFLICT (repo_id, trunk) DO UPDATE SET lane = excluded.lane,
                    version = excluded.version
                  WHERE excluded.version > lane_views.version`,
              ),
              ...chunks(e.reviews).map(
                (c) => sql`INSERT INTO review_facts (repo_id, review_id, number, status, answered,
                    waited_secs, findings, answers, created_at, version)
                  SELECT ${sql.literal(columns(10))} FROM json_each(${c}) WHERE true
                  ON CONFLICT (repo_id, review_id) DO UPDATE SET number = excluded.number,
                    status = excluded.status, answered = excluded.answered,
                    waited_secs = excluded.waited_secs, findings = excluded.findings,
                    answers = excluded.answers, created_at = excluded.created_at,
                    version = excluded.version
                  WHERE excluded.version > review_facts.version`,
              ),
            ];
            if (statements.length > 0) yield* batch.run(statements);
          }).pipe(wrap("apply projection")),
      });
    }),
  );
}
