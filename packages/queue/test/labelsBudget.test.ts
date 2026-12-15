import { describe, expect, it } from "@effect/vitest";
import { GitHub, GitHubBudgetExceeded } from "@mergeloop/github";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { asDecided, Reads } from "../src/Labels.ts";
import { deliver } from "../src/Outbox.ts";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

describe("a spent HTTP budget through the label view", () => {
  it.effect("leavesUnsentLabelWritesAndTheirRetriesUntouched", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        for (const pr of [1, 2]) {
          yield* seed(
            store.transaction(
              q.enqueue(
                {
                  pr,
                  op: { op: "label", pr, change: "remove", label: TRIGGER },
                  label: { decided: 0, after: 1 },
                },
                0,
              ),
            ),
          );
        }
        const before = yield* q.outbox(10);
        const gh = yield* asDecided(
          GitHub.of({
            ...run.gh.service(),
            pullRequest: () => Effect.fail(new GitHubBudgetExceeded(800)),
          }),
          new Reads(),
        );
        const budget = { left: 50 };
        yield* deliver(REPO, budget).pipe(Effect.provideService(GitHub, gh));
        expect(yield* q.outbox(10)).toEqual(before);
        expect(budget.left).toBe(49);
      }),
      run.layer,
    );
  });
});
