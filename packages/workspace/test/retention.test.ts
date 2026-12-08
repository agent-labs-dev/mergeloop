import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Projection } from "../src/Projection.ts";
import { RETENTION_MS, Retention } from "../src/Retention.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { event, exit, INSTALLATION, name, repo } from "./fixtures.ts";
import { exec, Services, T0 } from "./support.ts";

const NOW = T0 + RETENTION_MS;

const count = (table: string) =>
  Effect.map(exec(`SELECT count(*) AS n FROM ${table}`), (rows) => rows[0]?.n);

describe("Retention", () => {
  it.effect("oldHistoryGoesInBoundedChunksAndTheEdgeStays", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      yield* repo(1, 1, "o/a");
      yield* (yield* Projection).apply([
        ...Array.from({ length: 5 }, (_, i) =>
          exit(1, i + 1, i + 1, "merged", { at: T0 - 1 - i, steps: { waiting: 1 } }),
        ),
        // Exactly 13 months old: kept.
        exit(1, 9, 9, "merged", { at: T0, steps: { waiting: 1 } }),
        event(1, 10, 1, "fix", "x", T0 - 1),
        event(1, 11, 1, "fix", "x", T0),
      ]);
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 3, remaining: 3 });
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 2, remaining: 1 });
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 1, remaining: 0 });
      expect(yield* r.prune(NOW, 2)).toEqual({ deleted: 0, remaining: 0 });
      expect([yield* count("exits"), yield* count("exit_steps"), yield* count("events")]).toEqual([
        1, 1, 1,
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aRepoGoneLongerThanRetentionGoesWithItsHistory", () =>
    Effect.gen(function* () {
      const r = yield* Retention;
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, { repoId: 1, name: name("o/a") }, true, T0);
      yield* w.setHasConfig(1, { repoId: 2, name: name("o/b") }, true, T0);
      yield* (yield* Projection).apply([
        exit(1, 1, 1, "merged", { at: NOW - 10 }),
        exit(2, 1, 1, "merged", { at: NOW - 10 }),
        {
          _tag: "Lane",
          installationId: INSTALLATION,
          repoId: 1,
          trunk: "main",
          lane: Option.some(Lane.emptyLane),
          version: 1,
        },
      ]);
      yield* w.forget(1, 1, T0 - 1);
      yield* w.forget(1, 2, T0);
      yield* r.prune(NOW, 1);
      while ((yield* r.prune(NOW, 1)).remaining > 0) {}
      const repos = yield* exec("SELECT repo_id FROM repos ORDER BY repo_id");
      expect(repos.map((x) => x.repo_id)).toEqual([2]);
      const exits = yield* exec("SELECT repo_id FROM exits");
      expect(exits.map((x) => x.repo_id)).toEqual([2]);
      expect([yield* count("lane_views"), yield* count("lane_entries")]).toEqual([0, 0]);
    }).pipe(Effect.provide(Services)),
  );
});
