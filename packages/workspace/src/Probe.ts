// Checks, on whatever SQLite runs the workspace database, each behaviour of SQLite and of the
// driver the services rely on, and measures the limits they are written against. Run it on D1
// to learn whether D1 is the SQLite the tests ran on. It writes while it runs: give it a database
// of its own. It removes what it wrote, whatever the outcome, and its last check says whether
// the database is as it found it.
import { Lane, RepoName } from "@mergeloop/core";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import { History } from "./History.ts";
import { bytesOf, MAX_VALUE_BYTES } from "./internal.ts";
import { migrate, WORKSPACE_DDL } from "./Migrations.ts";
import { Projection } from "./Projection.ts";
import { Sessions } from "./Sessions.ts";
import { Workspaces } from "./Workspaces.ts";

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

export interface ProbeReport {
  readonly checks: ReadonlyArray<ProbeCheck>;
  readonly limits: {
    readonly boundParameters: Measured;
    /** UTF-8 bytes of one statement's text. */
    readonly statement: Measured;
    /** UTF-8 bytes of one bound string, stored in a row. */
    readonly value: Measured;
    /** Terms of one compound SELECT. */
    readonly compoundTerms: Measured;
    /** What the services assume of a value or row. */
    readonly assumedValueBytes: number;
  };
}

/** What the probe writes: scratch tables `probe_*`, and rows of this installation and repo. */
const INSTALLATION = 2 ** 52 + 17;
const REPO = 2 ** 52 + 19;
const SCRATCH = ["probe_strict", "probe_kv", "probe_blob", "probe_value"];

class ProbeFailed extends Data.TaggedError("ProbeFailed")<{ readonly message: string }> {}

const describe = (e: unknown): string => {
  const parts: Array<string> = [];
  let at: unknown = e;
  for (let i = 0; i < 6 && at !== undefined && at !== null; i++) {
    if (typeof at !== "object") {
      parts.push(String(at));
      break;
    }
    const o = at as { _tag?: unknown; message?: unknown; cause?: unknown; reason?: unknown };
    if (typeof o.message === "string" && o.message !== "") {
      parts.push(`${typeof o._tag === "string" ? `${o._tag}: ` : ""}${o.message}`);
    }
    at = o.cause ?? o.reason;
  }
  const text = [...new Set(parts)].join(" <- ");
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
};

const expectThat = (ok: boolean, message: string) =>
  ok ? Effect.void : Effect.fail(new ProbeFailed({ message }));

const largest = <R>(
  lo: number,
  hi: number,
  fits: (n: number) => Effect.Effect<unknown, unknown, R>,
): Effect.Effect<Measured, never, R> =>
  Effect.gen(function* () {
    const attempt = (n: number) =>
      Effect.match(fits(n), { onFailure: describe, onSuccess: () => undefined });
    const atLo = yield* attempt(lo);
    if (atLo !== undefined) return { max: 0, capped: false, refusal: `even ${lo} fails: ${atLo}` };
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

const STORE_TABLES = WORKSPACE_DDL.flatMap((ddl) => {
  const m = /^CREATE TABLE (\w+)/.exec(ddl);
  return m?.[1] === undefined ? [] : [m[1]];
});

/** Runs every check and measures the limits. Never fails: a failed check says why. */
export const probe: Effect.Effect<
  ProbeReport,
  never,
  SqlClient.SqlClient | Batch | Workspaces | Sessions | Projection | History
> = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const batch = yield* Batch;
  const workspaces = yield* Workspaces;
  const sessions = yield* Sessions;
  const projection = yield* Projection;
  const history = yield* History;
  const run = (statement: string, ...params: ReadonlyArray<unknown>) =>
    sql.unsafe<Record<string, unknown>>(statement, params as ReadonlyArray<never>);
  const now = yield* Clock.currentTimeMillis;
  const token = `probe:${now}`;
  const checks: Array<ProbeCheck> = [];
  const add = <E, R>(name: string, effect: Effect.Effect<string, E, R>) =>
    effect.pipe(
      Effect.map((detail): ProbeCheck => ({ name, ok: true, detail })),
      Effect.catchCause((cause) =>
        Effect.succeed<ProbeCheck>({
          name,
          ok: false,
          detail: describe(cause.reasons[0]?._tag === "Fail" ? cause.reasons[0].error : cause),
        }),
      ),
      Effect.tap((c) => Effect.sync(() => checks.push(c))),
      Effect.asVoid,
    );
  const refused = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.matchEffect(effect, {
      onFailure: (e) => Effect.succeed(describe(e)),
      onSuccess: () => Effect.fail(new ProbeFailed({ message: "was accepted" })),
    });

  const cleanup = Effect.gen(function* () {
    for (const t of SCRATCH) yield* run(`DROP TABLE IF EXISTS ${t}`);
    yield* run("DELETE FROM repos WHERE installation_id = ?", INSTALLATION);
    for (const t of [
      "events",
      "exits",
      "exit_steps",
      "lane_views",
      "lane_entries",
      "review_facts",
    ]) {
      yield* run(`DELETE FROM ${t} WHERE installation_id = ?`, INSTALLATION);
    }
    // The AUTOINCREMENT keys the probe drew stay drawn: ids only grow, so nothing reads them.
    yield* run("DELETE FROM sessions WHERE token_hash LIKE 'probe:%'");
    yield* run("DELETE FROM login_codes WHERE code_hash LIKE 'probe:%'");
  });
  const fingerprint = Effect.gen(function* () {
    const counts: Array<string> = [];
    for (const t of [...STORE_TABLES, "migrations"]) {
      const [row] = yield* run(`SELECT count(*) AS n FROM ${t}`);
      counts.push(`${t}=${row?.n}`);
    }
    return counts.join(" ");
  });

  yield* add("earlier runs' rows swept", Effect.as(cleanup, "swept"));
  const before = yield* Effect.orElseSucceed(fingerprint, () => "unreadable");

  const limits = yield* Effect.gen(function* () {
    yield* add(
      "migrations: applied, and again a no-op",
      Effect.gen(function* () {
        const rows = yield* run("SELECT name FROM sqlite_schema WHERE type = 'table'");
        const have = new Set(rows.map((r) => r.name));
        const missing = STORE_TABLES.filter((t) => !have.has(t));
        yield* expectThat(missing.length === 0, `missing: ${missing.join(", ")}`);
        const again = yield* migrate;
        yield* expectThat(again.length === 0, `ran again: ${JSON.stringify(again)}`);
        return `all ${STORE_TABLES.length} tables`;
      }),
    );
    yield* add(
      "scratch tables",
      Effect.gen(function* () {
        yield* run("CREATE TABLE probe_strict (n INTEGER NOT NULL) STRICT");
        yield* run("CREATE TABLE probe_kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL) STRICT");
        yield* run("CREATE TABLE probe_blob (b BLOB NOT NULL) STRICT");
        yield* run("CREATE TABLE probe_value (v TEXT NOT NULL) STRICT");
        return "created";
      }),
    );
    yield* add(
      "STRICT: a wrong type is refused",
      refused(run("INSERT INTO probe_strict (n) VALUES (?)", "abc")),
    );
    yield* add(
      "upsert from json_each with WHERE true: inserts, then updates only to a higher version",
      Effect.gen(function* () {
        const upsert = (rows: ReadonlyArray<readonly [string, number]>) =>
          run(
            `INSERT INTO probe_kv (k, v)
             SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)
             WHERE true ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE excluded.v > probe_kv.v
             RETURNING k, v`,
            JSON.stringify(rows),
          );
        yield* upsert([
          ["a", 2],
          ["b", 1],
        ]);
        const back = yield* upsert([
          ["a", 1],
          ["a", 3],
          ["a", 2],
        ]);
        const rows = yield* run("SELECT k, v FROM probe_kv ORDER BY k");
        const got = `${JSON.stringify(rows.map((r) => [r.k, r.v]))}, returned ${back.length}`;
        yield* expectThat(got === '[["a",3],["b",1]], returned 1', got);
        return got;
      }),
    );
    yield* add(
      "RETURNING: an update that matches, one that does not, a delete, a DO NOTHING",
      Effect.gen(function* () {
        const upd = yield* run("UPDATE probe_kv SET v = v + 1 WHERE k = 'a' RETURNING v");
        const none = yield* run("UPDATE probe_kv SET v = 0 WHERE k = 'zz' RETURNING v");
        const del = yield* run("DELETE FROM probe_kv WHERE k = 'b' RETURNING k");
        const nothing = yield* run(
          "INSERT INTO probe_kv (k, v) VALUES ('a', 0) ON CONFLICT DO NOTHING RETURNING k",
        );
        const got = [upd.length, none.length, del.length, nothing.length].join(",");
        yield* expectThat(got === "1,0,1,0", got);
        return got;
      }),
    );
    yield* add(
      "row values: a triple compared, and IN a subquery of pairs",
      Effect.gen(function* () {
        const [lt] = yield* run("SELECT (1, 2, 3) < (?, ?, ?) AS x", 1, 2, 4);
        const [inn] = yield* run(
          "SELECT (1, 'a') IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?)) AS x",
          '[[1,"a"]]',
        );
        yield* expectThat(lt?.x === 1 && inn?.x === 1, `lt ${lt?.x}, in ${inn?.x}`);
        return "both hold";
      }),
    );
    yield* add(
      "json_extract: an object as its JSON text, a number as INTEGER or REAL",
      Effect.gen(function* () {
        const [r] = yield* run(
          `SELECT json_extract(?, '$.author') AS a, typeof(json_extract(?, '$.n')) AS i,
             typeof(json_extract(?, '$.r')) AS r`,
          '{"author":{"login":"x"}}',
          '{"n":3}',
          '{"r":3.5}',
        );
        const got = `${r?.a} ${r?.i} ${r?.r}`;
        yield* expectThat(got === '{"login":"x"} integer real', got);
        return got;
      }),
    );
    yield* add(
      "BLOB: bound bytes read back equal",
      Effect.gen(function* () {
        yield* run("INSERT INTO probe_blob (b) VALUES (?)", Uint8Array.of(0, 1, 255));
        const [row] = yield* run("SELECT b FROM probe_blob");
        const back = [...bytesOf(row?.b)].join(",");
        const [eq] = yield* run(
          "SELECT count(*) AS n FROM probe_blob WHERE b = ?",
          Uint8Array.of(0, 1, 255),
        );
        yield* expectThat(back === "0,1,255" && eq?.n === 1, `read ${back}, matched ${eq?.n}`);
        return `read as ${Array.isArray(row?.b) ? "array" : typeof row?.b}`;
      }),
    );
    yield* add(
      "batch: in order, each statement's rows, and one that fails undoes the others",
      Effect.gen(function* () {
        const [a, b] = yield* batch.run([
          sql<{ v: number }>`INSERT INTO probe_kv (k, v) VALUES ('c', 1) RETURNING v`,
          sql<{ v: number }>`UPDATE probe_kv SET v = v + 1 WHERE k = 'c' RETURNING v`,
        ]);
        const why = yield* refused(
          batch.run([
            sql`UPDATE probe_kv SET v = 100 WHERE k = 'c'`,
            sql`INSERT INTO probe_strict (n) VALUES (${"abc"})`,
          ]),
        );
        const [c] = yield* run("SELECT v FROM probe_kv WHERE k = 'c'");
        const got = `${a[0]?.v} ${b[0]?.v} then ${c?.v}`;
        yield* expectThat(got === "1 2 then 2", `${got} (${why})`);
        return got;
      }),
    );
    yield* add(
      "scalar max over an aggregate, ASCII lower",
      Effect.gen(function* () {
        const [r] = yield* run(
          "SELECT max(count(*), 1) AS m, lower('ÉA') AS l FROM probe_kv WHERE false",
        );
        yield* expectThat(r?.m === 1 && r?.l === "Éa", `${r?.m} ${r?.l}`);
        return `${r?.m} ${r?.l}`;
      }),
    );

    yield* add(
      "window functions: row_number and count over a partition",
      Effect.gen(function* () {
        const rows = yield* run(
          `SELECT g, v, row_number() OVER (PARTITION BY g ORDER BY v) AS rn,
             count(*) OVER (PARTITION BY g) AS n
           FROM (SELECT 1 AS g, 3 AS v UNION ALL SELECT 1, 1 UNION ALL SELECT 2, 5)
           ORDER BY g, rn`,
        );
        const got = JSON.stringify(rows.map((r) => [r.g, r.v, r.rn, r.n]));
        yield* expectThat(got === "[[1,1,1,2],[1,3,2,2],[2,5,1,1]]", got);
        return got;
      }),
    );

    yield* add(
      "MATERIALIZED, INDEXED BY, and a rank read by LIMIT OFFSET on an ordered index",
      Effect.gen(function* () {
        const [m] = yield* run(
          "WITH a AS MATERIALIZED (SELECT 2 AS x) SELECT a.x AS x FROM a, a AS b",
        );
        const plan = yield* run(
          `EXPLAIN QUERY PLAN SELECT secs FROM exit_steps INDEXED BY exit_steps_by_step
           WHERE installation_id = ? AND step = 'waiting' AND at > 0 ORDER BY secs LIMIT 1 OFFSET 3`,
          INSTALLATION,
        );
        const detail = plan.map((r) => r.detail).join("; ");
        yield* expectThat(
          m?.x === 2 && detail.includes("exit_steps_by_step") && !detail.includes("TEMP B-TREE"),
          `${m?.x} ${detail}`,
        );
        return detail;
      }),
    );

    yield* add(
      "UPDATE … FROM, and OFFSET by a scalar subquery",
      Effect.gen(function* () {
        yield* run("INSERT INTO probe_kv (k, v) VALUES ('u1', 1), ('u2', 2)");
        yield* run(
          `UPDATE probe_kv SET v = j.v FROM (SELECT 'u1' AS k, 10 AS v) AS j WHERE probe_kv.k = j.k`,
        );
        const [u] = yield* run("SELECT v FROM probe_kv WHERE k = 'u1'");
        const [o] = yield* run(
          `SELECT (SELECT k FROM probe_kv WHERE k LIKE 'u%' ORDER BY k LIMIT 1
            OFFSET (SELECT count(*) - 1 FROM probe_kv WHERE k LIKE 'u%')) AS k`,
        );
        const got = `${u?.v} ${o?.k}`;
        yield* expectThat(got === "10 u2", got);
        return got;
      }),
    );

    // The services' own round trips.
    yield* add(
      "round trip: a projection replayed, a version-guarded lane, the history read",
      Effect.gen(function* () {
        yield* workspaces.setHasConfig(
          INSTALLATION,
          { repoId: REPO, name: new RepoName({ owner: "probe", name: "probe" }) },
          true,
          now,
        );
        const exitRow = {
          _tag: "Exit" as const,
          installationId: INSTALLATION,
          repoId: REPO,
          seq: 1,
          trunk: "main",
          pr: 1,
          outcome: "merged",
          detail: "",
          summary: Lane.emptyPrSummary,
          enqueuedAt: Option.some(now - 1000),
          steps: Option.some({ waiting: 1 }),
          head: Option.none(),
          at: now,
        };
        const laneRow = (version: number) => ({
          _tag: "Lane" as const,
          installationId: INSTALLATION,
          repoId: REPO,
          trunk: "main",
          lane: Option.some(Lane.emptyLane),
          version,
          at: now,
        });
        yield* projection.apply([exitRow, laneRow(2)]);
        yield* projection.apply([exitRow, laneRow(1)]);
        const lanes = (yield* history.lanes(INSTALLATION, 5, Option.none())).rows;
        const stats = (yield* history.exitStats(
          INSTALLATION,
          { repoId: Option.none(), within: Option.none(), author: Option.none() },
          1,
          0,
          now + 1,
        )).rows;
        const got = `lanes ${lanes.map((l) => l.version)}, merged ${stats.at(-1)?.merged}, p50 ${Option.getOrNull(stats.at(-1)?.p50Secs ?? Option.none())}`;
        yield* expectThat(got === "lanes 2, merged 1, p50 1", got);
        return got;
      }),
    );
    yield* add(
      "round trip: a session check won once, a code taken once",
      Effect.gen(function* () {
        yield* sessions.create(token, {
          kind: { _tag: "Setup" },
          expiresAt: now + 60_000,
          checkedAt: 0,
          github: Option.none(),
        });
        const first = yield* sessions.claimCheck(token, now, now + 1000);
        const second = yield* sessions.claimCheck(token, now, now + 1000);
        const sealed = { nonce: Uint8Array.of(1), ciphertext: Uint8Array.of(2) };
        yield* sessions.createLoginCode(token, {
          tokenHash: token,
          challenge: "c",
          token: sealed,
          expiresAt: now + 60_000,
        });
        const taken = yield* sessions.takeLoginCode(token, now);
        const again = yield* sessions.takeLoginCode(token, now);
        const got = `${first} ${second} ${taken._tag} ${again._tag}`;
        yield* expectThat(got === "true false Taken Missing", got);
        return got;
      }),
    );

    // Limits, measured.
    const params = yield* largest(1, 1000, (n) =>
      run(`SELECT ?${n} AS v`, ...Array.from({ length: n }, () => 0)),
    );
    yield* add("limit: bound parameters", Effect.succeed(JSON.stringify(params)));
    const statementOf = (n: number) => {
      const start = "SELECT length('";
      const end = "') AS n";
      return `${start}${"x".repeat(Math.max(n - start.length - end.length, 0))}${end}`;
    };
    const statement = yield* largest(1024, 1024 * 1024, (n) => run(statementOf(n)));
    yield* add("limit: statement bytes", Effect.succeed(JSON.stringify(statement)));
    const value = yield* largest(1_000_000, 4_000_000, (n) =>
      Effect.andThen(
        run("INSERT INTO probe_value (v) VALUES (?)", "x".repeat(n)),
        run("DELETE FROM probe_value"),
      ),
    );
    yield* add(
      "limit: a stored value",
      Effect.flatMap(
        expectThat(value.max >= MAX_VALUE_BYTES - 64, `assumed ${MAX_VALUE_BYTES}`),
        () => Effect.succeed(JSON.stringify(value)),
      ),
    );
    const compoundTerms = yield* largest(2, 64, (n) =>
      run(Array.from({ length: n }, (_, i) => `SELECT ${i}`).join(" UNION ALL ")),
    );
    yield* add("limit: compound SELECT terms", Effect.succeed(JSON.stringify(compoundTerms)));
    return {
      boundParameters: params,
      statement,
      value,
      compoundTerms,
      assumedValueBytes: MAX_VALUE_BYTES,
    };
  }).pipe(Effect.ensuring(Effect.ignore(cleanup)));

  yield* add(
    "left nothing behind",
    Effect.gen(function* () {
      const after = yield* fingerprint;
      yield* expectThat(after === before, `before: ${before}\nafter: ${after}`);
      return "every table's rows as found";
    }),
  );
  return { checks, limits };
}).pipe(
  Effect.catchCause((cause) => {
    const none = { max: 0, capped: false, refusal: "not measured" };
    return Effect.succeed<ProbeReport>({
      checks: [{ name: "probe", ok: false, detail: describe(cause) }],
      limits: {
        boundParameters: none,
        statement: none,
        value: none,
        compoundTerms: none,
        assumedValueBytes: MAX_VALUE_BYTES,
      },
    });
  }),
);
