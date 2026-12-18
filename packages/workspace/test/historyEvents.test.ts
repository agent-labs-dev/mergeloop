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
        yield* (yield* Projection).apply([
          event(R, 1, 4, "enqueued", "", T0, A),
          event(R, 2, 5, "enqueued", "", T0 + 1, A),
          event(R, 3, 4, "rebasing", "onto main", T0 + 2, A),
          // Another repo's, and another installation's: never this repo's.
          event(8, 4, 4, "merged", "x", T0 + 3, A),
        ]);
        const h = yield* History;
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
});
