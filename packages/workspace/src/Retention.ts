// What keeps the workspace database within D1's 10 GB: projections older than 13 months, and
// everything of repositories gone longer than that, deleted in bounded chunks.
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { DAY_MS, naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { Batch } from "./Batch.ts";
import type { Swept } from "./Sessions.ts";

/** How long history is kept: 13 months, past the dashboard's longest window of 90 days. */
export const RETENTION_MS = 396 * DAY_MS;

export class Retention extends Context.Service<
  Retention,
  {
    /**
     * Deletes, in one batch, up to `limit` rows of each kind older than `RETENTION_MS` at `now`,
     * and of each kind of repositories gone that long, then those repositories once nothing
     * refers to them. Call again while `remaining` is not 0.
     */
    readonly prune: (now: number, limit: number) => Effect.Effect<Swept, StoreError>;
  }
>()("@mergeloop/workspace/Retention") {
  static readonly layer = Layer.effect(
    Retention,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;
      return Retention.of({
        prune: (now, limit) =>
          Effect.gen(function* () {
            yield* naturals({ now, limit });
            const cut = now - RETENTION_MS;
            const old = sql`SELECT id FROM exits WHERE at < ${cut} ORDER BY at, id LIMIT ${limit}`;
            const gone = sql`SELECT installation_id, repo_id FROM repos WHERE gone_at < ${cut}`;
            const ofGone = (table: string, key: string) =>
              sql`SELECT ${sql.literal(key)} FROM ${sql.literal(table)}
                WHERE (installation_id, repo_id) IN (${gone}) LIMIT ${limit}`;
            const refers = (table: string) =>
              sql`EXISTS (SELECT 1 FROM ${sql.literal(table)} x
                WHERE x.installation_id = repos.installation_id AND x.repo_id = repos.repo_id)`;
            const count = (table: string) =>
              sql`(SELECT count(*) FROM ${sql.literal(table)}
                WHERE (installation_id, repo_id) IN (${gone}))`;
            const results = yield* batch.run([
              sql`DELETE FROM exit_steps WHERE (installation_id, repo_id, seq) IN
                (SELECT installation_id, repo_id, seq FROM exits WHERE id IN (${old}))`,
              sql<{ id: number }>`DELETE FROM exits WHERE id IN (${old}) RETURNING id`,
              sql<{ id: number }>`DELETE FROM events WHERE id IN
                (SELECT id FROM events WHERE at < ${cut} LIMIT ${limit}) RETURNING id`,
              sql<{ id: number }>`DELETE FROM review_facts WHERE rowid IN
                (SELECT rowid FROM review_facts WHERE created_at < ${cut} LIMIT ${limit})
                RETURNING 1 AS id`,
              sql`DELETE FROM exit_steps WHERE (installation_id, repo_id, seq) IN
                (SELECT installation_id, repo_id, seq FROM exits WHERE id IN
                  (${ofGone("exits", "id")}))`,
              sql<{ id: number }>`DELETE FROM exits WHERE id IN (${ofGone("exits", "id")})
                RETURNING id`,
              sql<{ id: number }>`DELETE FROM events WHERE id IN (${ofGone("events", "id")})
                RETURNING id`,
              sql<{ id: number }>`DELETE FROM review_facts WHERE rowid IN
                (${ofGone("review_facts", "rowid")}) RETURNING 1 AS id`,
              sql<{ id: number }>`DELETE FROM lane_entries WHERE rowid IN
                (${ofGone("lane_entries", "rowid")}) RETURNING 1 AS id`,
              sql<{ id: number }>`DELETE FROM lane_views WHERE rowid IN
                (${ofGone("lane_views", "rowid")}) RETURNING 1 AS id`,
              sql<{ id: number }>`DELETE FROM repos WHERE gone_at < ${cut}
                AND NOT ${refers("exits")} AND NOT ${refers("events")}
                AND NOT ${refers("review_facts")} AND NOT ${refers("lane_views")}
                AND NOT ${refers("lane_entries")}
                RETURNING 1 AS id`,
              sql<{ n: number }>`SELECT
                (SELECT count(*) FROM exits WHERE at < ${cut})
                + (SELECT count(*) FROM events WHERE at < ${cut})
                + (SELECT count(*) FROM review_facts WHERE created_at < ${cut})
                + ${count("exits")} + ${count("events")} + ${count("review_facts")}
                + ${count("lane_views")} + ${count("lane_entries")}
                + (SELECT count(*) FROM repos WHERE gone_at < ${cut}) AS n`,
            ]);
            const left = results[11];
            let deleted = 0;
            for (const r of results.slice(0, 11)) deleted += r.length;
            return { deleted, remaining: left[0]?.n ?? 0 };
          }).pipe(wrap("prune history")),
      });
    }),
  );
}
