import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { Projection } from "../src/Projection.ts";
import { event } from "./fixtures.ts";
import { exec, Services } from "./support.ts";

it.effect(
  "splitsTheRepositoryCheckAlongWithLargeProjectionPayloads",
  () =>
    Effect.gen(function* () {
      const installationId = 4_503_599_627_370_000;
      const firstRepoId = 4_503_599_627_000_000;
      const count = 60_000;
      yield* exec(
        `WITH RECURSIVE ids(i) AS (
        SELECT 1 UNION ALL SELECT i + 1 FROM ids WHERE i < ?
      ) INSERT INTO repos (installation_id, repo_id, name)
        SELECT ?, ? + i, 'o/r' || i FROM ids`,
        count,
        installationId,
        firstRepoId,
      );
      const rows = Array.from({ length: count }, (_, i) =>
        event(firstRepoId + i + 1, 1, 1, "enqueued", "", 1, installationId),
      );
      expect(yield* (yield* Projection).apply(rows)).toEqual({ applied: count, refused: [] });
    }).pipe(Effect.provide(Services)),
  { timeout: 60_000 },
);
