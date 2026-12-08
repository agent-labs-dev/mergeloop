import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** The workspaces MergeLoop knows: one per GitHub App installation. */
export class Workspaces extends Context.Service<
  Workspaces,
  {
    readonly count: Effect.Effect<number>;
  }
>()("@mergeloop/server/Workspaces") {
  /** Backed by any `SqlClient`; the Worker gives it D1's. */
  static readonly layer = Layer.effect(
    Workspaces,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return Workspaces.of({
        count: sql<{ n: number }>`SELECT count(*) AS n FROM workspaces`.pipe(
          Effect.map((rows) => rows[0]?.n ?? 0),
          Effect.orDie,
        ),
      });
    }),
  );

  /** A fixed count, for tests that need no database. */
  static readonly layerMemory = (count: number) =>
    Layer.succeed(Workspaces, Workspaces.of({ count: Effect.succeed(count) }));
}
