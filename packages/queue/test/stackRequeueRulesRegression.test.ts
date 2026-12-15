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
        const p = new Pending("requeue", 0);
        yield* Loop.readRepo(REPO, p, true);
        // Only main's required CI matters; preview is optional there. The upper layer's
        // immediate base is pr-1, whose lack of branch rules must not make preview required.
        const decided = p.labelWrites.map((o) => `${o.pr} ${o.change} ${o.label}`);
        expect(decided).toContain(`2 add ${TRIGGER}`);
        // The lower layer is labeled by the stack's own read, once GitHub shows the upper's.
      }),
      run.layer,
    );
  });
});
