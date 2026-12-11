import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

describe("a failed stack's automatic re-queue", () => {
  it.effect("judges an upper layer by the stack target's required checks", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(10, [1, 2], []);
        for (const n of [1, 2]) s.pr(n).labels = [FAILED];
        s.required = ["ci"];
        s.push(2, "author-fix");
        s.checksOn.set(
          "author-fix",
          new Map([
            ["ci", "Passed"],
            ["preview", "Failed"],
          ]),
        );
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const store = yield* RepoStore;
        yield* seed(store.setLabelHead(1, `retry-checks:${FAILED}`, run.gh.state.head(1)));
        yield* seed(store.setLabelHead(2, `retry-checks:${FAILED}`, "pr-2-v0"));
        yield* Loop.readRepo(REPO, new Pending("requeue", 0), true);
        // Only main's required CI matters; preview is optional there. The upper layer's
        // immediate base is pr-1, whose lack of branch rules must not make preview required.
        expect(run.labels(2)).toContain(TRIGGER);
        expect(run.labels(1)).toContain(TRIGGER);
      }),
      run.layer,
    );
  });
});
