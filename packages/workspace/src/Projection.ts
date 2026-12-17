// The writer repository objects call to project their history into the workspace database, for
// the dashboard and the API to read across repositories.
//
// The contract with the writer:
// - Every row names the installation the repository was in when the row was written: the row
//   belongs to that installation for good, whatever happens to the repository later.
// - Events and exits are keyed by the repository's own `seq`, and a replayed row changes nothing.
// - A run is keyed by its job's key and attempt, and a replayed row changes nothing: the first
//   written stands.
// - Lanes and review facts carry a `version` the writer keeps per repository, that only grows,
//   across a lane's deletion and re-creation too. A row lands only with a higher version than the
//   stored one; an equal one changes nothing; a deleted lane is a tombstone with its own version.
// - A row is accepted only for an installation that has a `repos` row of its repository, live
//   or former, so a write still draining after a transfer lands with the installation that made
//   it. Any other row is refused with `retry: true`: perhaps not yet, perhaps never (a pruned or
//   unknown repository), so the writer bounds its retries.
import { Lane, Metered, Review, ReviewStatus, Spend, Steps } from "@mergeloop/core";
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { bit, naturals, utf8Bytes } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { chunksOf, cutText, LIST_BYTES, MAX_VALUE_BYTES, recordFits } from "./internal.ts";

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

/** A lane as its object saved it; `None` once deleted. `at`: when it was saved or deleted. */
export interface LaneRow extends Keyed {
  readonly _tag: "Lane";
  readonly trunk: string;
  readonly lane: Option.Option<Lane.Lane>;
  readonly version: number;
  readonly at: number;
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

/**
 * What the job's own events said of its agent runs (its `Spend` events): what the proxy's meter
 * cannot see. For the dashboard alone; billing never reads it.
 */
export interface RunsShown {
  /** Agent runs: a review's reviewer and each verifying seat, a rebase's each conflict. */
  readonly runs: number;
  /** The runs that did not do their task. */
  readonly failed: number;
  readonly turns: number;
}

/** What `events` say of their job's agent runs: every event that tells of one, counted. */
export const shownOf = (
  events: ReadonlyArray<{ readonly kind: string; readonly message: string }>,
): RunsShown => {
  let runs = 0;
  let failed = 0;
  let turns = 0;
  for (const e of events) {
    const spend = Spend.parse(e.kind, e.message);
    if (Option.isNone(spend)) continue;
    runs++;
    if (!spend.value.done) failed++;
    turns += spend.value.turns;
  }
  return { runs, failed, turns };
};

/** The longest job key a run is stored under, in UTF-8 bytes. */
export const JOB_KEY_MAX = 512;

/**
 * The most a run's shown counts may say: the job's own word, held to what one job could tell
 * (the runner keeps at most 500 of its events, each run's turns a `u32`), so no sum of them
 * nears what SQLite's integers hold.
 */
export const SHOWN_RUNS_MAX = 1_000;
export const SHOWN_TURNS_MAX = SHOWN_RUNS_MAX * 4_294_967_295;

/**
 * What one attempt of a job spent, as the model proxy metered it, under the job's key and attempt:
 * written by the job's requester when its result is delivered.
 */
export interface RunRow extends Keyed {
  readonly _tag: "Run";
  /** The job's id across the deployment: billing's `jobKey`. */
  readonly jobKey: string;
  readonly attempt: number;
  readonly pr: number;
  /** When the result was delivered. */
  readonly at: number;
  /** The requester's own task for the job, never one the job named. */
  readonly task: Spend.SpendTask;
  readonly effort: Option.Option<string>;
  /** As the proxy's record gave it, in the delivered result. */
  readonly metered: Metered.Summary;
  readonly shown: RunsShown;
}

export type ProjectionRow = EventRow | ExitRow | LaneRow | ReviewRow | RunRow;

/**
 * A row `apply` would not write, by its index in the rows given, and why. `retry`: its
 * repository is not known in its installation, which may change (the repository's row is
 * written later), or may never (the row was pruned, or never existed): the writer bounds its
 * retries. Otherwise it never will land.
 */
export interface Refused {
  readonly index: number;
  readonly reason: string;
  readonly retry: boolean;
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
  readonly kind: "events" | "exits" | "reviews" | "runs";
  readonly json: string;
}

/**
 * A lane's encoding: its header, its entries as `[position, entry]` JSON, and the token that names
 * this write in `lane_views.writer`.
 */
interface EncodedLane {
  readonly row: LaneRow;
  readonly header: string | null;
  readonly entries: ReadonlyArray<string>;
  readonly writer: string;
}

/** Fails with the reason unless `json`, as one bound value with its brackets, fits. */
const bindable = (json: string, what: string) => {
  const bytes = utf8Bytes(json) + 2;
  return bytes > MAX_VALUE_BYTES
    ? Effect.fail(`a ${what} of ${bytes} bytes as JSON passes the ${MAX_VALUE_BYTES}-byte limit`)
    : Effect.succeed(json);
};

const fits: typeof recordFits = (table, written) => recordFits(table, written);
const reason = <A>(self: Effect.Effect<A, { readonly message: string }>) =>
  Effect.mapError(self, (e) => e.message);

const ids = (args: Readonly<Record<string, number>>) =>
  naturals(args).pipe(Effect.mapError((e) => e.message));

const STATUSES: ReadonlyArray<string> = ReviewStatus.ReviewStatus.literals;
const TASKS: ReadonlyArray<string> = Spend.ALL_TASKS;

/** The row's encoding, or why it is refused. */
const encode = (row: ProjectionRow): Effect.Effect<Encoded | EncodedLane, string> =>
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
        yield* reason(
          fits("events", { kind: row.kind, message, task: spend?.task ?? null, model, effort }),
        );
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
        return { kind: "events", json };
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
        yield* reason(
          fits("exits", {
            trunk: row.trunk,
            outcome: row.outcome,
            detail,
            summary: JSON.stringify(summary),
            author_login: author,
            steps: stepsObject === null ? null : JSON.stringify(stepsObject),
            head,
          }),
        );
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
        return { kind: "exits", json };
      }
      case "Lane": {
        yield* ids({ version: row.version, at: row.at });
        const writer = crypto.randomUUID();
        if (Option.isNone(row.lane)) {
          yield* reason(fits("lane_views", { trunk: row.trunk, header: null, writer }));
          return { row, header: null, entries: [], writer };
        }
        const { entries, ...header } = (yield* laneObject(row.lane.value)) as {
          entries: ReadonlyArray<unknown>;
        };
        const headerJson = JSON.stringify(header);
        yield* reason(fits("lane_views", { trunk: row.trunk, header: headerJson, writer }));
        const encoded: Array<string> = [];
        for (const [position, entry] of entries.entries()) {
          const json = JSON.stringify([position, entry]);
          yield* reason(fits("lane_entries", { trunk: row.trunk, entry: json }));
          encoded.push(yield* bindable(json, "lane entry"));
        }
        return { row, header: headerJson, entries: encoded, writer };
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
        yield* reason(
          fits("review_facts", {
            status: row.status,
            findings: JSON.stringify(findings),
            answers: JSON.stringify(answers),
          }),
        );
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
        return { kind: "reviews", json };
      }
      case "Run": {
        yield* ids({ attempt: row.attempt, pr: row.pr, at: row.at, ...row.shown });
        if (row.jobKey === "") return yield* Effect.fail("a run with no job key");
        if (utf8Bytes(row.jobKey) > JOB_KEY_MAX)
          return yield* Effect.fail(`a job key past ${JOB_KEY_MAX} bytes`);
        if (!TASKS.includes(row.task)) return yield* Effect.fail(`unknown task ${row.task}`);
        if (row.shown.failed > row.shown.runs)
          return yield* Effect.fail("more runs failed than the job ran");
        if (row.shown.runs > SHOWN_RUNS_MAX || row.shown.turns > SHOWN_TURNS_MAX)
          return yield* Effect.fail("more runs or turns than a job tells of");
        const read = Metered.decode(row.metered);
        if (Exit.isFailure(read)) return yield* Effect.fail("a metered spend that does not read");
        const m = read.value;
        const effort = Option.getOrNull(row.effort);
        yield* reason(
          fits("runs", {
            job_key: row.jobKey,
            task: row.task,
            model: m.model,
            effort,
            unit: m.unit,
          }),
        );
        const json = yield* bindable(
          JSON.stringify([
            ...key,
            row.jobKey,
            row.attempt,
            row.pr,
            row.at,
            row.task,
            m.model,
            effort,
            m.unit,
            m.amount,
            m.tokens.input,
            m.tokens.cacheRead,
            m.tokens.cacheWrite,
            m.tokens.cacheWriteLong,
            m.tokens.output,
            m.refusals,
            m.responses,
            m.cut,
            row.shown.runs,
            row.shown.failed,
            row.shown.turns,
          ]),
          "run",
        );
        return { kind: "runs", json };
      }
    }
  });

/** `json_extract(value, '$[0]'), …`: a JSON array's first `n` elements, as columns. */
const columns = (n: number) =>
  Array.from({ length: n }, (_, i) => `json_extract(value, '$[${i}]')`).join(", ");

/**
 * How large one batch of `apply` gets. D1 documents no limit on a batch's statements or bytes,
 * only that each statement is held to the per-statement limits, that a batch of 2,000 statements
 * runs, and that the whole batch call must finish in 30 seconds
 * (developers.cloudflare.com/d1/platform/limits): these stay well within what it shows working.
 */
export const BATCH_STATEMENTS = 500;
export const BATCH_BYTES = 8 * 1024 * 1024;

/** Statements that must commit together, and the bytes they bind. */
interface Unit {
  readonly statements: ReadonlyArray<Statement.Statement<object>>;
  readonly bytes: number;
  /** The rows it writes, by index, each with its `installation/repo`. */
  readonly rows: ReadonlyArray<{ readonly index: number; readonly pair: string }>;
}

/** One batch: its statements, and the rows they write. */
interface Run {
  readonly statements: Array<Statement.Statement<object>>;
  readonly rows: Array<{ readonly index: number; readonly pair: string }>;
}

/** `installation/repo` as the check of a batch's repositories binds it: `[installation, repo]`. */
const pairOf = (pair: string): Array<number> => pair.split("/").map(Number);

/** The bytes a pair takes in the list a check binds. */
const pairBytes = (pair: string): number => utf8Bytes(JSON.stringify(pairOf(pair))) + 1;

/**
 * The lists a batch's check binds, each within `LIST_BYTES`: one statement a list. A batch of
 * many repositories names more than one value may hold.
 */
const pairLists = (pairs: ReadonlyArray<string>): Array<Array<Array<number>>> =>
  chunksOf(pairs.map(pairOf), (p) => utf8Bytes(JSON.stringify(p)), LIST_BYTES);

/**
 * At most this many lists hold `bytes` of pairs: `chunksOf` closes a list only when the next pair
 * would pass `LIST_BYTES`, and a pair is a few dozen bytes, so every list but the last is over
 * half full.
 */
const listsFor = (bytes: number): number => 1 + Math.floor(bytes / (LIST_BYTES / 2));

/**
 * Units packed into batches of at most `BATCH_STATEMENTS` and `BATCH_BYTES`, the check of the
 * batch's repositories counted: its statements and the bytes of the pairs it binds. A larger unit
 * goes alone.
 */
const batches = (units: ReadonlyArray<Unit>): Array<Run> => {
  const out: Array<Run> = [];
  let run: Run = { statements: [], rows: [] };
  let bytes = 0;
  let pairs = new Set<string>();
  let listed = 0;
  for (const u of units) {
    const own = [...new Set(u.rows.map((r) => r.pair))];
    const more = own.reduce((n, p) => (pairs.has(p) ? n : n + pairBytes(p)), 0);
    if (
      run.statements.length > 0 &&
      (run.statements.length + u.statements.length + listsFor(listed + more) > BATCH_STATEMENTS ||
        bytes + u.bytes + listed + more > BATCH_BYTES)
    ) {
      out.push(run);
      run = { statements: [], rows: [] };
      bytes = 0;
      pairs = new Set();
      listed = 0;
    }
    run.statements.push(...u.statements);
    run.rows.push(...u.rows);
    bytes += u.bytes;
    for (const p of own) {
      if (!pairs.has(p)) {
        pairs.add(p);
        listed += pairBytes(p);
      }
    }
  }
  if (run.statements.length > 0) out.push(run);
  return out;
};

export class Projection extends Context.Service<
  Projection,
  {
    /**
     * Checks each row, then writes every row that passed. A row that does not pass (a bad id,
     * status or step time, a row past the size limit, a repository its installation does not
     * know) is returned with why, and keeps no other row from being written: a writer retrying
     * its outbox in order is never stuck behind it.
     *
     * Rows go in batches of at most `BATCH_STATEMENTS` statements and `BATCH_BYTES` bound bytes,
     * each statement binding at most `LIST_BYTES` of rows. What must commit together does: a
     * lane's header with all its entries, an exit with its steps. Rows of separate batches commit
     * separately: as each row is idempotent, a writer that retries after a failure writes again
     * only what is missing.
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
      /** The row's repository is known in its installation: its first two elements. */
      const known = sql.literal(`EXISTS (SELECT 1 FROM repos r
        WHERE r.installation_id = json_extract(value, '$[0]')
          AND r.repo_id = json_extract(value, '$[1]'))`);

      const laneUnit = (index: number, l: EncodedLane): Unit => {
        const { installationId, repoId, trunk, version, at } = l.row;
        const token = l.writer;
        const key = sql`installation_id = ${installationId} AND repo_id = ${repoId}
          AND trunk = ${trunk}`;
        const entryChunks = chunks(l.entries);
        return {
          bytes: utf8Bytes(l.header ?? "") + entryChunks.reduce((n, c) => n + utf8Bytes(c), 0),
          rows: [{ index, pair: `${installationId}/${repoId}` }],
          statements: [
            // Lands, under this write's token, only with a higher version, and only while its
            // installation knows its repository, as every other projection's insert.
            sql`INSERT INTO lane_views (installation_id, repo_id, trunk, header, version, writer, at)
              SELECT ${installationId}, ${repoId}, ${trunk}, ${l.header}, ${version}, ${token}, ${at}
              WHERE EXISTS (SELECT 1 FROM repos r
                WHERE r.installation_id = ${installationId} AND r.repo_id = ${repoId})
              ON CONFLICT (installation_id, repo_id, trunk) DO UPDATE SET header = excluded.header,
                version = excluded.version, writer = excluded.writer, at = excluded.at
              WHERE excluded.version > lane_views.version`,
            sql`DELETE FROM lane_entries WHERE ${key}
              AND version <> (SELECT version FROM lane_views WHERE ${key})`,
            // Only the write that landed adds entries: an equal version, or one under a
            // tombstone, adds none.
            ...entryChunks.map(
              (c) => sql`INSERT INTO lane_entries
                  (installation_id, repo_id, trunk, position, version, entry)
                SELECT ${installationId}, ${repoId}, ${trunk}, json_extract(value, '$[0]'),
                  ${version}, json_extract(value, '$[1]')
                FROM json_each(${c})
                WHERE (SELECT writer FROM lane_views WHERE ${key}) = ${token}
                ON CONFLICT DO NOTHING`,
            ),
          ],
        };
      };

      return Projection.of({
        apply: (rows) =>
          Effect.gen(function* () {
            const refused: Array<Refused> = [];
            const encoded: Array<{ index: number; e: Encoded | EncodedLane }> = [];
            for (const [index, row] of rows.entries()) {
              const r = yield* Effect.result(encode(row));
              if (r._tag === "Failure") refused.push({ index, reason: r.failure, retry: false });
              else encoded.push({ index, e: r.success });
            }
            // Which repositories their installations know, read once.
            const pairs = [
              ...new Set(
                encoded.map(({ index }) => `${rows[index]?.installationId}/${rows[index]?.repoId}`),
              ),
            ].map((p) => p.split("/").map(Number));
            const knownPairs = new Set<string>();
            for (const run of chunksOf(pairs, (p) => utf8Bytes(JSON.stringify(p)), LIST_BYTES)) {
              const found = yield* sql<{ installation_id: number; repo_id: number }>`
                SELECT installation_id, repo_id FROM repos
                WHERE (installation_id, repo_id) IN (SELECT json_extract(value, '$[0]'),
                  json_extract(value, '$[1]') FROM json_each(${JSON.stringify(run)}))`;
              for (const f of found) knownPairs.add(`${f.installation_id}/${f.repo_id}`);
            }
            type Row = { readonly index: number; readonly pair: string; readonly json: string };
            const byKind: Record<Encoded["kind"], Array<Row>> = {
              events: [],
              exits: [],
              reviews: [],
              runs: [],
            };
            const lanes: Array<{ index: number; lane: EncodedLane }> = [];
            for (const { index, e } of encoded) {
              const row = rows[index];
              if (row === undefined) continue;
              const pair = `${row.installationId}/${row.repoId}`;
              if (!knownPairs.has(pair)) {
                refused.push({
                  index,
                  reason: `repository ${row.repoId} is not known in installation ${row.installationId}`,
                  retry: true,
                });
              } else if ("kind" in e) byKind[e.kind].push({ index, pair, json: e.json });
              else lanes.push({ index, lane: e });
            }
            /** Runs of rows within `LIST_BYTES`, each as its JSON array and its rows. */
            const runs = (list: ReadonlyArray<Row>) =>
              chunksOf(list, (r) => utf8Bytes(r.json), LIST_BYTES).map((run) => ({
                json: `[${run.map((r) => r.json).join(",")}]`,
                rows: run.map(({ index, pair }) => ({ index, pair })),
              }));
            const units: Array<Unit> = [
              ...runs(byKind.events).map(({ json: c, rows }) => ({
                bytes: utf8Bytes(c),
                rows,
                statements: [
                  sql`INSERT INTO events (installation_id, repo_id, seq, pr, at, kind, message,
                      task, done, turns, cost_usd, model, effort)
                    SELECT ${sql.literal(columns(13))} FROM json_each(${c}) WHERE ${known}
                    ON CONFLICT DO NOTHING`,
                ],
              })),
              // An exit, then the steps of the exit as it is stored: a replay's steps never.
              ...runs(byKind.exits).map(({ json: c, rows }) => ({
                bytes: 2 * utf8Bytes(c),
                rows,
                statements: [
                  sql`INSERT INTO exits (installation_id, repo_id, seq, trunk, pr, outcome,
                      detail, summary, author_login, enqueued_at, duration_secs, steps, head, at)
                    SELECT ${sql.literal(columns(14))} FROM json_each(${c}) WHERE ${known}
                    ON CONFLICT DO NOTHING`,
                  sql`INSERT INTO exit_steps
                      (installation_id, repo_id, seq, step, secs, at, author_login)
                    SELECT x.installation_id, x.repo_id, x.seq, s.key, s.value, x.at, x.author_login
                    FROM json_each(${c}) k
                      JOIN exits x ON x.installation_id = json_extract(k.value, '$[0]')
                        AND x.repo_id = json_extract(k.value, '$[1]')
                        AND x.seq = json_extract(k.value, '$[2]'),
                      json_each(x.steps) s
                    WHERE x.outcome = 'merged'
                    ON CONFLICT DO NOTHING`,
                ],
              })),
              ...lanes.map(({ index, lane }) => laneUnit(index, lane)),
              ...runs(byKind.reviews).map(({ json: c, rows }) => ({
                bytes: utf8Bytes(c),
                rows,
                statements: [
                  sql`INSERT INTO review_facts (installation_id, repo_id, review_id, number,
                      status, answered, waited_secs, findings, answers, created_at, version)
                    SELECT ${sql.literal(columns(11))} FROM json_each(${c}) WHERE ${known}
                    ON CONFLICT (installation_id, repo_id, review_id) DO UPDATE
                    SET number = excluded.number, status = excluded.status,
                      answered = excluded.answered, waited_secs = excluded.waited_secs,
                      findings = excluded.findings, answers = excluded.answers,
                      created_at = excluded.created_at, version = excluded.version
                    WHERE excluded.version > review_facts.version`,
                ],
              })),
              ...runs(byKind.runs).map(({ json: c, rows }) => ({
                bytes: utf8Bytes(c),
                rows,
                statements: [
                  sql`INSERT INTO runs (installation_id, repo_id, job_key, attempt, pr, at, task,
                      model, effort, unit, amount, input, cache_read, cache_write,
                      cache_write_long, output, refusals, responses, cut, shown_runs,
                      shown_failed, shown_turns)
                    SELECT ${sql.literal(columns(22))} FROM json_each(${c}) WHERE ${known}
                    ON CONFLICT DO NOTHING`,
                ],
              })),
            ];
            // Each batch first reads which of its repositories are still known: in the batch's
            // one transaction, what its inserts' own checks saw. A row whose repository went
            // between the read above and the batch landed nothing, and is said so.
            for (const run of batches(units)) {
              // The check, a statement a list: one value cannot name every repository of a
              // large batch.
              const lists = pairLists([...new Set(run.rows.map((r) => r.pair))]);
              const results = (yield* batch.run([
                ...lists.map(
                  (list) =>
                    sql<{ pair: string }>`SELECT installation_id || '/' || repo_id AS pair
                      FROM repos
                      WHERE (installation_id, repo_id) IN (SELECT json_extract(value, '$[0]'),
                        json_extract(value, '$[1]') FROM json_each(${JSON.stringify(list)}))`,
                ),
                ...run.statements,
              ])) as unknown as ReadonlyArray<ReadonlyArray<{ pair: string }>>;
              const held = new Set(
                results.slice(0, lists.length).flatMap((known) => known.map((k) => k.pair)),
              );
              for (const r of run.rows) {
                if (!held.has(r.pair)) {
                  refused.push({
                    index: r.index,
                    reason: `repository ${r.pair.split("/")[1]} was no longer known in installation ${r.pair.split("/")[0]} when written`,
                    retry: true,
                  });
                }
              }
            }
            refused.sort((a, b) => a.index - b.index);
            return { applied: rows.length - refused.length, refused };
          }).pipe(wrap("apply projection")),
      });
    }),
  );
}
