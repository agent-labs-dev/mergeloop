// A repo's queue events as D1's projection keeps them (`History.events`): what a status shows of a
// repo whose object it does not ask.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { History } from "../src/History.ts";
import { Projection } from "../src/Projection.ts";
import { Workspaces } from "../src/Workspaces.ts";
import { event, name } from "./fixtures.ts";
import { Services, T0 } from "./support.ts";

const A = 1;
const R = 7;

describe("a repo's projected events", () => {
  it.effect(
    "are newest first by the object's seq, of a PR or of all, at most as many as asked",
    () =>
      Effect.gen(function* () {
        yield* (yield* Workspaces).setHasConfig(A, { repoId: R, name: name("a/r") }, true, T0);
        // Another repo of the installation, so the projection keeps its event too.
        yield* (yield* Workspaces).setHasConfig(A, { repoId: 8, name: name("a/other") }, true, T0);
        yield* (yield* Projection).apply([
          event(R, 1, 4, "enqueued", "", T0, A),
          event(R, 2, 5, "enqueued", "", T0 + 1, A),
          event(R, 3, 4, "rebasing", "onto main", T0 + 2, A),
          // Another repo's: never this repo's.
          event(8, 4, 4, "merged", "x", T0 + 3, A),
        ]);
        const h = yield* History;
        // The other repo's event is kept, and is its own.
        expect((yield* h.events(A, 8, Option.none(), 10)).map((e) => e.kind)).toEqual(["merged"]);
        const kinds = (pr: Option.Option<number>, limit: number) =>
          Effect.map(h.events(A, R, pr, limit), (es) => es.map((e) => `${e.pr} ${e.kind}`));
        expect(yield* kinds(Option.none(), 10)).toEqual(["4 rebasing", "5 enqueued", "4 enqueued"]);
        expect(yield* kinds(Option.some(4), 10)).toEqual(["4 rebasing", "4 enqueued"]);
        expect(yield* kinds(Option.none(), 1)).toEqual(["4 rebasing"]);
        const [first] = yield* h.events(A, R, Option.some(4), 1);
        expect(first).toEqual({
          pr: 4,
          at: new Date(T0 + 2).toISOString(),
          kind: "rebasing",
          message: "onto main",
        });
        expect(yield* h.events(2, R, Option.none(), 10)).toEqual([]);
      }).pipe(Effect.provide(Services)),
  );

  it.effect("are read within the bounds every page is: a page size, a PR's number", () =>
    Effect.gen(function* () {
      const h = yield* History;
      for (const [pr, limit] of [
        [Option.none(), 0],
        [Option.none(), 100_000],
        [Option.some(-1), 10],
      ] as const) {
        const refused = yield* Effect.flip(h.events(A, R, pr, limit));
        expect(refused._tag).toBe("StoreError");
      }
    }).pipe(Effect.provide(Services)),
  );
});
