// Checks, on whatever SQLite runs the store, each behaviour of SQLite the store relies on, and
// measures the limits it is written against. Run it where the store runs (a Durable Object) to
// learn whether that runtime is the SQLite the tests ran on. It writes: give it a database of its
// own, never a repo's.
import { Lane, Review } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { MAX_ROW_BYTES } from "./internal.ts";
import { migrate } from "./Migrations.ts";
import { ReadCache } from "./ReadCache.ts";
import { RepoStore } from "./RepoStore.ts";
import { ReviewStore } from "./ReviewStore.ts";
import { StoreError } from "./StoreError.ts";

export interface ProbeCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** A limit found by search: the largest size that worked, and why the next one failed. */
export interface Measured {
  readonly max: number;
  /** The search reached its ceiling: the limit is `max` or more. */
  readonly capped: boolean;
  readonly refusal: string;
}

export interface ProbeLimits {
  /** UTF-8 bytes of one bound string. */
  readonly value: Measured;
  /** UTF-8 bytes of the strings of a two-column row. */
  readonly row: Measured;
  readonly boundParameters: Measured;
  /** UTF-8 bytes of one statement's text. */
  readonly statement: Measured;
  /** Whether a 100 KiB statement runs. */
  readonly statement100KiB: boolean;
  /** The store's own limit on a row, `MAX_ROW_BYTES`. */
  readonly storeRowLimit: number;
}

export interface ProbeReport {
  readonly checks: ReadonlyArray<ProbeCheck>;
  readonly limits: ProbeLimits;
}

const KiB = 1024;
const MiB = 1024 * KiB;

/** Every message in an error's `cause` chain, for a check's detail. */
const describe = (e: unknown): string => {
  const parts: Array<string> = [];
  let at: unknown = e;
  for (let i = 0; i < 6 && at !== undefined && at !== null; i++) {
    if (typeof at === "object") {
      const o = at as { _tag?: unknown; message?: unknown; cause?: unknown; reason?: unknown };
      const tag = typeof o._tag === "string" ? `${o._tag}: ` : "";
      if (typeof o.message === "string" && o.message !== "") parts.push(`${tag}${o.message}`);
      at = o.cause ?? o.reason;
    } else {
      parts.push(String(at));
      break;
    }
  }
  const text = [...new Set(parts)].join(" <- ");
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
};

class ProbeFailed extends Data.TaggedError("ProbeFailed")<{ readonly message: string }> {}

const fail = (message: string) => Effect.fail(new ProbeFailed({ message }));

const expectThat = (ok: boolean, message: string) => (ok ? Effect.void : fail(message));

/** Succeeds with why `effect` failed; fails if it succeeded. */
const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: (e) => Effect.succeed(describe(e)),
      onSuccess: () => fail("was accepted"),
    }),
  );

/** Runs one check: its detail on success, the failure's on failure. Never fails, never dies. */
const check = <E, R>(name: string, effect: Effect.Effect<string, E, R>) =>
  effect.pipe(
    Effect.map((detail): ProbeCheck => ({ name, ok: true, detail })),
    Effect.catchCause((cause) =>
      Effect.succeed<ProbeCheck>({
        name,
        ok: false,
        detail: describe(cause.reasons[0]?._tag === "Fail" ? cause.reasons[0].error : cause),
      }),
    ),
  );

/**
 * The largest `n` in `[lo, hi]` that `fits`, by binary search, with the refusal of the next. Each
 * trial is a real statement, so this is what the database does, not what it documents.
 */
const largest = <R>(
  lo: number,
  hi: number,
  fits: (n: number) => Effect.Effect<unknown, unknown, R>,
): Effect.Effect<Measured, ProbeFailed, R> =>
  Effect.gen(function* () {
    const attempt = (n: number) =>
      Effect.match(fits(n), {
        onFailure: (e) => describe(e),
        onSuccess: () => undefined,
      });
    const atLo = yield* attempt(lo);
    if (atLo !== undefined) return yield* fail(`even ${lo} fails: ${atLo}`);
    if ((yield* attempt(hi)) === undefined) return { max: hi, capped: true, refusal: "" };
    let good = lo;
    let bad = hi;
    while (bad - good > 1) {
      const mid = good + Math.floor((bad - good) / 2);
      if ((yield* attempt(mid)) === undefined) good = mid;
      else bad = mid;
    }
    return { max: good, capped: false, refusal: (yield* attempt(bad)) ?? "" };
  });

const measured = (m: Measured, unit: string) =>
  m.capped ? `${m.max} ${unit} or more (search ceiling)` : `${m.max} ${unit}; next: ${m.refusal}`;

const decodeJudged = Schema.decodeUnknownSync(Review.Judged);

const SCRATCH = ["probe_strict", "probe_ret", "probe_ints", "probe_auto", "probe_tx", "probe_row"];

/**
 * Runs every check and measures the limits, on the store the context holds. Never fails: a check
 * that fails says why in its detail.
 */
export const probe: Effect.Effect<
  ProbeReport,
  never,
  SqlClient.SqlClient | RepoStore | ReadCache | ReviewStore
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const store = yield* RepoStore;
  const cache = yield* ReadCache;
  const reviews = yield* ReviewStore;
  const run = <A extends object = Record<string, unknown>>(
    statement: string,
    ...params: ReadonlyArray<unknown>
  ) => sql.unsafe<A>(statement, params as ReadonlyArray<never>);
  const now = yield* Clock.currentTimeMillis;
  // Each run's rows are its own, so the probe can run again on the same database.
  const nonce = `${now.toString(36)}${(yield* Random.nextIntBetween(0, 36 ** 4)).toString(36)}`;
  const pr = 1 + (now % 1_000_000);
  const checks: Array<ProbeCheck> = [];
  const add = <E, R>(name: string, effect: Effect.Effect<string, E, R>) =>
    Effect.map(check(name, effect), (c) => {
      checks.push(c);
    });
  const dropScratch = Effect.forEach(SCRATCH, (t) => run(`DROP TABLE IF EXISTS ${t}`), {
    discard: true,
  });

  yield* add(
    "scratch tables",
    Effect.gen(function* () {
      yield* dropScratch;
      yield* run("CREATE TABLE probe_strict (n INTEGER NOT NULL) STRICT");
      yield* run("CREATE TABLE probe_ret (k TEXT PRIMARY KEY, v INTEGER NOT NULL) STRICT");
      yield* run("CREATE TABLE probe_ints (n INTEGER PRIMARY KEY) STRICT");
      yield* run(
        "CREATE TABLE probe_auto (id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT NOT NULL) STRICT",
      );
      yield* run("CREATE TABLE probe_tx (v TEXT NOT NULL) STRICT");
      yield* run("CREATE TABLE probe_row (a TEXT NOT NULL, b TEXT NOT NULL) STRICT");
      return "created";
    }),
  );

  // Schema and constraints.
  yield* add(
    "migrations: applied, and again a no-op",
    Effect.gen(function* () {
      const tables = yield* run<{ n: number }>(
        "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN ('meta', 'lanes', 'events', 'exits', 'reviews', 'review_findings', 'review_questions', 'gh_repo', 'gh_values')",
      );
      yield* expectThat(tables[0]?.n === 9, `store tables: ${tables[0]?.n}`);
      const again = yield* migrate;
      yield* expectThat(again.length === 0, `ran again: ${JSON.stringify(again)}`);
      return "9 store tables; second migrate ran nothing";
    }),
  );
  yield* add(
    "foreign keys: PRAGMA foreign_keys is on, and settable",
    Effect.gen(function* () {
      const read = Effect.map(run<{ foreign_keys: number }>("PRAGMA foreign_keys"), (rows) =>
        String(rows[0]?.foreign_keys),
      );
      const set = (v: "ON" | "OFF") =>
        Effect.match(run(`PRAGMA foreign_keys = ${v}`), {
          onFailure: (e) => `refused (${describe(e)})`,
          onSuccess: () => "accepted",
        });
      const before = yield* read;
      const off = yield* set("OFF");
      const afterOff = yield* read;
      const on = yield* set("ON");
      const after = yield* read;
      const detail = `was ${before}; OFF ${off} -> ${afterOff}; ON ${on} -> ${after}`;
      yield* expectThat(after === "1", detail);
      return detail;
    }),
  );
  yield* add(
    "foreign keys: a question for a missing review is refused",
    refused(
      run(
        `INSERT INTO review_questions (review, position, id, finding, question, asked_by)
         VALUES (-1, 1, 'q1', 'f1', 'why?', 'probe')`,
      ),
    ),
  );
  yield* add(
    "STRICT: a wrong type is refused",
    Effect.gen(function* () {
      yield* run("INSERT INTO probe_strict (n) VALUES (?)", 1);
      return yield* refused(run("INSERT INTO probe_strict (n) VALUES (?)", "abc"));
    }),
  );
  yield* add(
    "RETURNING: insert, update, delete, and an upsert that updates",
    Effect.gen(function* () {
      const v = (rows: ReadonlyArray<{ v: number }>) => JSON.stringify(rows.map((r) => r.v));
      const ins = yield* run<{ v: number }>(
        "INSERT INTO probe_ret (k, v) VALUES ('a', 1) RETURNING v",
      );
      const upd = yield* run<{ v: number }>(
        "UPDATE probe_ret SET v = v + 1 WHERE k = 'a' RETURNING v",
      );
      const del = yield* run<{ v: number }>("DELETE FROM probe_ret WHERE k = 'a' RETURNING v");
      yield* run("INSERT INTO probe_ret (k, v) VALUES ('b', 1)");
      const ups = yield* run<{ v: number }>(
        `INSERT INTO probe_ret (k, v) VALUES ('b', 5)
         ON CONFLICT (k) DO UPDATE SET v = excluded.v RETURNING v`,
      );
      const got = [v(ins), v(upd), v(del), v(ups)].join(" ");
      yield* expectThat(got === "[1] [2] [2] [5]", got);
      return got;
    }),
  );
  yield* add(
    "upsert with WHERE: updates only when it holds",
    Effect.gen(function* () {
      const upsert = (n: number) =>
        run<{ v: number }>(
          `INSERT INTO probe_ret (k, v) VALUES ('b', ?)
           ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE excluded.v > probe_ret.v
           RETURNING v`,
          n,
        );
      const lower = yield* upsert(3);
      const higher = yield* upsert(9);
      const [row] = yield* run<{ v: number }>("SELECT v FROM probe_ret WHERE k = 'b'");
      const got = `lower -> ${lower.length} rows, higher -> ${JSON.stringify(higher)}, v=${row?.v}`;
      yield* expectThat(lower.length === 0 && higher[0]?.v === 9 && row?.v === 9, got);
      return got;
    }),
  );
  yield* add(
    "json_each: membership in 300 values bound as one parameter",
    Effect.gen(function* () {
      yield* run(
        "INSERT INTO probe_ints (n) SELECT value FROM json_each(?)",
        JSON.stringify(Array.from({ length: 1000 }, (_, i) => i + 1)),
      );
      const wanted = Array.from({ length: 300 }, (_, i) => 2 * (i + 1));
      const [row] = yield* run<{ n: number }>(
        "SELECT count(*) AS n FROM probe_ints WHERE n IN (SELECT value FROM json_each(?))",
        JSON.stringify(wanted),
      );
      yield* expectThat(row?.n === 300, `matched ${row?.n}`);
      return "300 of 300";
    }),
  );
  yield* add(
    "json_group_array: keeps the subquery's order",
    Effect.gen(function* () {
      const [row] = yield* run<{ a: string }>(
        "SELECT json_group_array(n) AS a FROM (SELECT n FROM probe_ints WHERE n <= 5 ORDER BY n DESC)",
      );
      yield* expectThat(row?.a === "[5,4,3,2,1]", `got ${row?.a}`);
      return row?.a ?? "";
    }),
  );
  yield* add(
    "partial index: the query plan uses it",
    Effect.gen(function* () {
      const plan = (q: string) =>
        Effect.map(run<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`), (rows) =>
          rows.map((r) => r.detail).join("; "),
        );
      const todo = yield* plan(
        "SELECT id FROM reviews WHERE status IN ('pending', 'running') ORDER BY id LIMIT 1",
      );
      const open = yield* plan(
        "SELECT review FROM review_questions WHERE answer IS NULL AND error IS NULL",
      );
      const detail = `todo: ${todo} | open: ${open}`;
      yield* expectThat(
        todo.includes("reviews_todo") && open.includes("review_questions_open"),
        detail,
      );
      return detail;
    }),
  );
  yield* add(
    "AUTOINCREMENT: continues after an explicit key, never reuses one",
    Effect.gen(function* () {
      const insert = (id: number | null) =>
        Effect.map(
          run<{ id: number }>("INSERT INTO probe_auto (id, v) VALUES (?, 'x') RETURNING id", id),
          (rows) => rows[0]?.id,
        );
      const explicit = yield* insert(1000);
      const next = yield* insert(null);
      yield* run("DELETE FROM probe_auto WHERE id = ?", next ?? 0);
      const after = yield* insert(null);
      const got = `${explicit}, ${next}, after delete ${after}`;
      yield* expectThat(explicit === 1000 && next === 1001 && after === 1002, got);
      return got;
    }),
  );
  yield* add(
    "trigger gh_repo_stays: a delete is refused",
    Effect.gen(function* () {
      const why = yield* refused(run("DELETE FROM gh_repo"));
      const [row] = yield* run<{ n: number }>("SELECT count(*) AS n FROM gh_repo");
      yield* expectThat(why.includes("gh_repo keeps its row"), why);
      yield* expectThat(row?.n === 1, `gh_repo rows: ${row?.n}`);
      return why;
    }),
  );

  // Transactions, through the store's own `transaction` and `afterCommit`.
  const rows = Effect.map(run<{ v: string }>("SELECT v FROM probe_tx ORDER BY rowid"), (rs) =>
    rs.map((r) => r.v).join(""),
  );
  const put = (v: string) => run("INSERT INTO probe_tx (v) VALUES (?)", v);
  yield* add(
    "transaction: a nested one rolls back to its savepoint, the outer commits",
    Effect.gen(function* () {
      yield* store.transaction(
        Effect.gen(function* () {
          yield* put("a");
          yield* store
            .transaction(Effect.andThen(put("b"), fail("inner")))
            .pipe(Effect.catchTag("ProbeFailed", () => Effect.void));
          yield* put("c");
        }),
      );
      const got = yield* rows;
      yield* expectThat(got === "ac", `rows: ${got}`);
      return `rows: ${got}`;
    }),
  );
  yield* add(
    "transaction: an outer failure rolls everything back",
    Effect.gen(function* () {
      yield* store
        .transaction(
          Effect.gen(function* () {
            yield* put("d");
            yield* store.transaction(put("e"));
            return yield* fail("outer");
          }),
        )
        .pipe(Effect.catchTag("ProbeFailed", () => Effect.void));
      const got = yield* rows;
      yield* expectThat(got === "ac", `rows: ${got}`);
      return `rows: ${got}`;
    }),
  );
  yield* add(
    "afterCommit: runs after a commit, not after a rollback",
    Effect.gen(function* () {
      const ran = yield* Ref.make<Array<string>>([]);
      const note = (s: string) => Ref.update(ran, (a) => [...a, s]);
      yield* store.transaction(
        Effect.gen(function* () {
          yield* store.afterCommit(note("committed"));
          yield* put("f");
          yield* note("body");
        }),
      );
      yield* store
        .transaction(Effect.andThen(store.afterCommit(note("rolled back")), fail("rollback")))
        .pipe(Effect.catchTag("ProbeFailed", () => Effect.void));
      const got = (yield* Ref.get(ran)).join(", ");
      yield* expectThat(got === "body, committed", got);
      return got;
    }),
  );

  // The store's round trips that matter most.
  yield* add(
    "round trip: save and load a lane",
    Effect.gen(function* () {
      const trunk = `probe-${nonce}`;
      const [lane] = Lane.sync(Lane.emptyLane, [
        {
          number: pr,
          priority: false,
          hold: Option.none(),
          summary: Lane.emptyPrSummary,
          layers: [],
          pin: Option.none(),
          labeled: [],
        },
      ]);
      const v1 = yield* store.saveLane(trunk, lane);
      const v2 = yield* store.saveLane(trunk, lane);
      const loaded = yield* store.loadLane(trunk);
      const encode = Schema.encodeSync(Lane.Lane);
      const same = JSON.stringify(encode(loaded)) === JSON.stringify(encode(lane));
      yield* expectThat(v1 === 1 && v2 === 2 && same, `versions ${v1}, ${v2}; equal ${same}`);
      yield* store.deleteLane(trunk);
      return "versions 1, 2; loaded equal";
    }),
  );
  yield* add(
    "round trip: an event recorded twice with one effect key is recorded once",
    Effect.gen(function* () {
      const key = `probe:${nonce}`;
      const first = yield* store.record(pr, "probe", nonce, now, key);
      const second = yield* store.record(pr, "probe", nonce, now, key);
      const events = (yield* store.events(Option.some(pr), 100)).filter((e) => e.message === nonce);
      const got = `${first}, ${second}, ${events.length} event`;
      yield* expectThat(first && !second && events.length === 1, got);
      return got;
    }),
  );
  yield* add(
    "round trip: a review's lifecycle",
    Effect.gen(function* () {
      const head = `probe-${nonce}`;
      const started = yield* reviews.startReview(pr, head, Option.none(), Option.none(), now);
      const claimed = yield* reviews.claimReview(45 * 60_000, now + 1);
      yield* expectThat(
        Option.isSome(claimed) && claimed.value.id === started.id,
        `claimed ${JSON.stringify(Option.map(claimed, (r) => r.id))}, started ${started.id}`,
      );
      const claim = Option.getOrThrow(claimed).claim;
      const judged = (id: string, asked: boolean) =>
        decodeJudged({
          id,
          kind: "security",
          title: "t",
          file: "a.rs",
          line: 3,
          confidence: 60,
          lean: "fine",
          finding: "f",
          unsure: "u",
          checked: ["c"],
          would_clear: "w",
          suggestion: "s",
          evidence: { command: "cargo test", failed: true },
          asked,
          bar: 90,
        });
      const finished = yield* reviews.finishReview(
        started.id,
        claim,
        {
          status: "asks",
          error: Option.none(),
          refused: false,
          ranOut: Option.none(),
          summary: "probe",
          findings: [judged("f1", true), judged("f2", false)],
          asked: ["probe"],
        },
        now + 2,
      );
      yield* expectThat(finished, "finishReview returned false");
      const q = yield* reviews.addQuestion(started.id, "f1", "why?", "probe", now + 3);
      const taken = yield* reviews.claimQuestion(45 * 60_000, now + 4);
      yield* expectThat(
        Option.isSome(taken) && taken.value[1].id === q.id,
        `claimed question ${JSON.stringify(Option.map(taken, ([, tq]) => tq.id))}`,
      );
      const [r] = Option.getOrThrow(taken);
      const answered = yield* reviews.answerQuestion(
        started.id,
        r.claim,
        q.id,
        { answer: "because" },
        now + 5,
      );
      const after = Option.getOrThrow(yield* reviews.review(started.id));
      const got = `status ${after.status}, ${after.findings.length} findings, question ${after.questions[0]?.id} answered ${answered}: ${Option.getOrUndefined(after.questions[0]?.answer ?? Option.none())}`;
      yield* expectThat(
        after.status === "asks" &&
          after.findings.length === 2 &&
          answered &&
          Option.getOrUndefined(after.questions[0]?.answer ?? Option.none()) === "because",
        got,
      );
      return got;
    }),
  );
  yield* add(
    "round trip: read cache mark, read, save, prune",
    Effect.gen(function* () {
      const key = `probe:${nonce}`;
      const first = yield* cache.githubValue(key, now);
      yield* cache.githubChanged({ kind: "value", key }, now);
      const marked = yield* cache.githubValue(key, now);
      yield* cache.saveGithubValue(key, marked.changes, { probe: nonce }, now);
      const read = yield* cache.githubValue(key, now);
      const value = Option.map(read.read, (r) => JSON.stringify(r.value));
      const pruned = yield* cache.pruneGithubReads(1, now + 2);
      const gone = yield* cache.githubValue(key, now + 2);
      const got = `first read ${Option.isSome(first.read)}, changes ${marked.changes}, read ${Option.getOrUndefined(value)}, pruned ${pruned}, after ${Option.isSome(gone.read)}`;
      yield* expectThat(
        Option.isNone(first.read) &&
          marked.changes === first.changes + 1 &&
          Option.getOrUndefined(value) === JSON.stringify({ probe: nonce }) &&
          pruned >= 1 &&
          Option.isNone(gone.read),
        got,
      );
      return got;
    }),
  );

  // Limits, measured.
  const ascii = (n: number) => "x".repeat(n);
  const value = yield* largest(MiB, 8 * MiB + 512 * KiB, (n) =>
    Effect.flatMap(run<{ n: number }>("SELECT length(?) AS n", ascii(n)), (r) =>
      r[0]?.n === n ? Effect.void : fail(`length ${r[0]?.n}`),
    ),
  ).pipe(Effect.option);
  yield* add(
    "limit: largest value",
    Option.match(value, {
      onNone: () => fail("not measured"),
      onSome: (m) => Effect.succeed(measured(m, "bytes")),
    }),
  );
  const row = yield* largest(MiB, 8 * MiB + 512 * KiB, (n) =>
    Effect.andThen(
      run("INSERT INTO probe_row (a, b) VALUES (?, ?)", ascii(n >> 1), ascii(n - (n >> 1))),
      run("DELETE FROM probe_row"),
    ),
  ).pipe(Effect.option);
  yield* add(
    "limit: largest row",
    Option.match(row, {
      onNone: () => fail("not measured"),
      onSome: (m) => Effect.succeed(measured(m, "bytes")),
    }),
  );
  yield* add(
    "limit: the store's row check fires before SQLite refuses",
    Effect.gen(function* () {
      const key = `probe:${nonce}:big`;
      const room = MAX_ROW_BYTES - key.length;
      yield* store.setMeta(key, ascii(room));
      const err = yield* store.setMeta(key, ascii(room + 1)).pipe(Effect.flip);
      yield* run("DELETE FROM meta WHERE key = ?", key);
      const ours =
        err instanceof StoreError && err.bytes === MAX_ROW_BYTES + 1 && err.cause === undefined;
      yield* expectThat(ours, `the row past the limit failed as: ${describe(err)}`);
      return `a row of ${MAX_ROW_BYTES} bytes is written; ${MAX_ROW_BYTES + 1} is refused by the store`;
    }),
  );
  const params = yield* largest(1, 100_000, (n) =>
    run(`SELECT ?${n} AS v`, ...Array.from({ length: n }, () => 0)),
  ).pipe(Effect.option);
  yield* add(
    "limit: bound parameters",
    Option.match(params, {
      onNone: () => fail("not measured"),
      onSome: (m) => Effect.succeed(measured(m, "parameters")),
    }),
  );
  const statementOf = (n: number) => {
    const head = "SELECT length('";
    const tail = "') AS n";
    return `${head}${ascii(Math.max(n - head.length - tail.length, 0))}${tail}`;
  };
  const statement = yield* largest(KiB, 16 * MiB, (n) => run(statementOf(n))).pipe(Effect.option);
  yield* add(
    "limit: statement size",
    Option.match(statement, {
      onNone: () => fail("not measured"),
      onSome: (m) => Effect.succeed(measured(m, "bytes")),
    }),
  );
  const statement100KiB = yield* Effect.match(run(statementOf(100 * KiB)), {
    onFailure: () => false,
    onSuccess: () => true,
  });
  yield* add("limit: a 100 KiB statement", Effect.succeed(statement100KiB ? "runs" : "refused"));

  yield* add("scratch tables dropped", Effect.as(dropScratch, "dropped"));

  const none: Measured = { max: 0, capped: false, refusal: "not measured" };
  return {
    checks,
    limits: {
      value: Option.getOrElse(value, () => none),
      row: Option.getOrElse(row, () => none),
      boundParameters: Option.getOrElse(params, () => none),
      statement: Option.getOrElse(statement, () => none),
      statement100KiB,
      storeRowLimit: MAX_ROW_BYTES,
    },
  };
}).pipe(
  // A defect outside every check (none is expected) is a report, not a crash.
  Effect.catchCause((cause) =>
    Effect.succeed<ProbeReport>({
      checks: [{ name: "probe", ok: false, detail: describe(cause) }],
      limits: {
        value: { max: 0, capped: false, refusal: "" },
        row: { max: 0, capped: false, refusal: "" },
        boundParameters: { max: 0, capped: false, refusal: "" },
        statement: { max: 0, capped: false, refusal: "" },
        statement100KiB: false,
        storeRowLimit: MAX_ROW_BYTES,
      },
    }),
  ),
);
