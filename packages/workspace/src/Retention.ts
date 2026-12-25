// What keeps the workspace database within D1's 10 GB: projections older than 13 months, and
// everything of repositories gone longer than that, deleted in bounded chunks; and what an
// uninstalled App leaves behind.
import { type StoreError, wrap } from "@mergeloop/store/errors";
import { DAY_MS, naturals } from "@mergeloop/store/internal";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { Batch } from "./Batch.ts";
import { TABLES, type Table } from "./internal.ts";
import { REMAINING_CAP, type Swept, sweepSize } from "./Sessions.ts";

/** How long history is kept: 13 months, past the dashboard's longest window of 90 days. */
export const RETENTION_MS = 396 * DAY_MS;

/**
 * The projection tables: every table keyed by installation and repository but `repos` itself,
 * read from the table spec, so a new one cannot be left out of what keeps a `repos` row.
 */
export const PROJECTIONS: ReadonlyArray<Table> = (Object.keys(TABLES) as Array<Table>).filter(
  (t) => t !== "repos" && "installation_id" in TABLES[t] && "repo_id" in TABLES[t],
);

export class Retention extends Context.Service<
  Retention,
  {
    /**
     * One batch, each step deleting up to `limit` rows: step rows, exits, events, runs and
     * review facts older than `RETENTION_MS` at `now`; lane tombstones deleted that long ago; every
     * projection row of repositories gone that long; then up to `limit` of those repositories
     * once nothing refers to them. `remaining` counts, up to `REMAINING_CAP`, the rows still
     * due, each once. Call again while it is not 0.
     */
    readonly prune: (now: number, limit: number) => Effect.Effect<Swept, StoreError>;
    /**
     * The App was uninstalled from the installation: deletes, up to `limit` rows of each table
     * a call, its secrets, settings, fair-use records and its account, and retires its live
     * repositories at `now`. Call again while `remaining` is not 0.
     *
     * Trusts its caller entirely, as `Workspaces.setEnabled` does: the caller has verified
     * GitHub's signature on the `installation` webhook that said so. Nothing here can tell.
     *
     * Kept on purpose: its billing row and its seats, which its Stripe subscription owns. The
     * Rust deletes nothing on an uninstall (`crates/web/src/webhook.rs` only logs it), so the
     * billing sync goes on seeing seats and quantity agree until Stripe ends the subscription.
     * And its history and former repositories, which `prune` deletes `RETENTION_MS` after `now`,
     * as for any repository gone. Nothing reads them in that time: installing the App again
     * makes a new installation, with a new id, that does not find them.
     */
    readonly forgetInstallation: (
      installationId: number,
      now: number,
      limit: number,
    ) => Effect.Effect<Swept, StoreError>;
  }
>()("@mergeloop/workspace/Retention") {
  static readonly layer = Layer.effect(
    Retention,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const batch = yield* Batch;

      /** At most `REMAINING_CAP` rows of `from`, counted. */
      const due = (from: Statement.Fragment) =>
        sql`(SELECT count(*) FROM (SELECT 1 ${from} LIMIT ${REMAINING_CAP}))`;

      return Retention.of({
        prune: (now, limit) =>
          Effect.gen(function* () {
            yield* naturals({ now });
            yield* sweepSize(limit);
            const cut = now - RETENTION_MS;
            const gone = sql`SELECT installation_id, repo_id FROM repos WHERE gone_at < ${cut}`;
            const ofGone = (table: string, key: string) =>
              sql`SELECT ${sql.literal(key)} FROM ${sql.literal(table)}
                WHERE (installation_id, repo_id) IN (${gone}) LIMIT ${limit}`;
            const refers = (table: string) =>
              sql`EXISTS (SELECT 1 FROM ${sql.literal(table)} x
                WHERE x.installation_id = repos.installation_id AND x.repo_id = repos.repo_id)`;
            const unreferred = sql.and(PROJECTIONS.map((t) => sql`NOT ${refers(t)}`));
            const stepKey = "installation_id, repo_id, seq";
            const results = yield* batch.run([
              // Step rows by their own time: those whose exit went with it, and any left behind.
              sql<{ n: number }>`DELETE FROM exit_steps WHERE (${sql.literal(stepKey)}, step) IN
                (SELECT ${sql.literal(stepKey)}, step FROM exit_steps WHERE at < ${cut}
                  LIMIT ${limit}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM exits WHERE id IN
                (SELECT id FROM exits WHERE at < ${cut} LIMIT ${limit}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM events WHERE id IN
                (SELECT id FROM events WHERE at < ${cut} LIMIT ${limit}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM runs WHERE id IN
                (SELECT id FROM runs WHERE at < ${cut} LIMIT ${limit}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM review_facts WHERE rowid IN
                (SELECT rowid FROM review_facts WHERE created_at < ${cut} LIMIT ${limit})
                RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM lane_views WHERE rowid IN
                (SELECT rowid FROM lane_views WHERE header IS NULL AND at < ${cut}
                  LIMIT ${limit}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM exit_steps WHERE (${sql.literal(stepKey)}, step) IN
                (SELECT ${sql.literal(stepKey)}, step FROM exit_steps
                  WHERE (installation_id, repo_id) IN (${gone}) LIMIT ${limit}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM exits WHERE id IN (${ofGone("exits", "id")})
                RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM events WHERE id IN (${ofGone("events", "id")})
                RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM runs WHERE id IN (${ofGone("runs", "id")})
                RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM review_facts WHERE rowid IN
                (${ofGone("review_facts", "rowid")}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM lane_entries WHERE rowid IN
                (${ofGone("lane_entries", "rowid")}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM lane_views WHERE rowid IN
                (${ofGone("lane_views", "rowid")}) RETURNING 1 AS n`,
              sql<{ n: number }>`DELETE FROM repos WHERE rowid IN (SELECT rowid FROM repos
                WHERE gone_at < ${cut} AND ${unreferred} LIMIT ${limit}) RETURNING 1 AS n`,
              // What is still due, each row once: a row both old and of a gone repo counts as old.
              sql<{ n: number }>`SELECT min(
                ${due(sql`FROM exit_steps WHERE at < ${cut} OR (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM exits WHERE at < ${cut} OR (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM events WHERE at < ${cut} OR (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM runs WHERE at < ${cut} OR (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM review_facts WHERE created_at < ${cut}
                    OR (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM lane_views WHERE (header IS NULL AND at < ${cut})
                    OR (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM lane_entries WHERE (installation_id, repo_id) IN (${gone})`)}
                + ${due(sql`FROM repos WHERE gone_at < ${cut}`)}, ${REMAINING_CAP}) AS n`,
            ]);
            const left = results[14];
            let deleted = 0;
            for (const r of results.slice(0, 14)) deleted += r.length;
            return { deleted, remaining: left[0]?.n ?? 0 };
          }).pipe(wrap("prune history")),
        forgetInstallation: (installationId, now, limit) =>
          Effect.gen(function* () {
            yield* naturals({ installationId, now });
            yield* sweepSize(limit);
            const scope = `installation:${installationId}`;
            const chunk = (table: string, where: Statement.Fragment) =>
              sql<{ n: number }>`DELETE FROM ${sql.literal(table)} WHERE rowid IN
                (SELECT rowid FROM ${sql.literal(table)} WHERE ${where} LIMIT ${limit})
                RETURNING 1 AS n`;
            const mine = sql`installation_id = ${installationId}`;
            const results = yield* batch.run([
              chunk("secrets", sql`scope = ${scope}`),
              chunk("workspace_settings", mine),
              chunk("fair_use", mine),
              chunk("workspaces", mine),
              sql<{ n: number }>`UPDATE repos SET gone_at = ${now} WHERE rowid IN
                (SELECT rowid FROM repos WHERE ${mine} AND gone_at IS NULL LIMIT ${limit})
                RETURNING 1 AS n`,
              sql<{ n: number }>`SELECT min(
                ${due(sql`FROM secrets WHERE scope = ${scope}`)}
                + ${due(sql`FROM workspace_settings WHERE ${mine}`)}
                + ${due(sql`FROM fair_use WHERE ${mine}`)}
                + ${due(sql`FROM workspaces WHERE ${mine}`)}
                + ${due(sql`FROM repos WHERE ${mine} AND gone_at IS NULL`)}, ${REMAINING_CAP}) AS n`,
            ]);
            const left = results[5];
            let deleted = 0;
            for (const r of results.slice(0, 5)) deleted += r.length;
            return { deleted, remaining: left[0]?.n ?? 0 };
          }).pipe(wrap("forget installation")),
      });
    }),
  );
}
