import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** The workspace store could not answer: worth a retry. */
export class StoreUnavailable extends Data.TaggedError("StoreUnavailable")<{
  readonly cause: unknown;
}> {}

/** The workspaces MergeLoop knows: one per GitHub App installation. */
export class Workspaces extends Context.Service<
  Workspaces,
  {
    readonly count: Effect.Effect<number, StoreUnavailable>;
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
          Effect.mapError((cause) => new StoreUnavailable({ cause })),
        ),
      });
    }),
  );

  /** A fixed count, for tests that need no database. */
  static readonly layerMemory = (count: number) =>
    Layer.succeed(Workspaces, Workspaces.of({ count: Effect.succeed(count) }));

  /** A store that never answers, for tests of the 503 path. */
  static readonly layerUnavailable = Layer.succeed(
    Workspaces,
    Workspaces.of({ count: Effect.fail(new StoreUnavailable({ cause: "down" })) }),
  );
}
