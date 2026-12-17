// Main's own fault, pinned as an expected failure until it is fixed: a lane has at most one active
// entry, and no commit refuses a second.
// A fix would have to have the commit check the lane it saves and refuse one with a second active
// entry.
import { describe, expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Pending } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import { Fake } from "../../support/FakeGitHub.ts";
import { Run } from "../../support/Run.ts";

const pr = (n: number) => n as PrNumber;

describe("a lane's active entry", () => {
  it.effect.fails("isOneTheCommitRefusesASecond", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(pr(1));
        s.addPr(pr(2));
      }),
    );
    run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const store = yield* RepoStore;
        const lane = yield* store.loadLane("main");
        const p = new Pending("two", 1);
        p.saveLane("main", Lane.activate(Lane.activate(lane, pr(1)), pr(2)));
        const done = yield* Effect.result(p.commit(Option.none()));
        expect(Result.isFailure(done) && done.failure).toMatchObject({ _tag: "SetAside" });
      }),
      run.layer,
    );
  });
});
