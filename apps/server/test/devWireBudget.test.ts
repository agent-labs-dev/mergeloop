import { describe, expect, it } from "@effect/vitest";
import { GitHub, GitHubBudgetExceeded, type GitHubError } from "@mergeloop/github";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import { asDecided, Reads } from "../../../packages/queue/src/Labels.ts";
import { deliver } from "../../../packages/queue/src/Outbox.ts";
import { Fake, TRIGGER } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { REPO, Run, seed } from "../../../packages/queue/test/support/Run.ts";
import { decode, encode } from "../src/DevWire.ts";

describe("a spent HTTP budget over the dev wire", () => {
  it.effect("leaves unsent label writes and their retries untouched", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addPr(1);
        s.addPr(2);
      }),
    );
    return Effect.gen(function* () {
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
          pullRequest: () =>
            Effect.fail(
              decode(
                JSON.parse(JSON.stringify(encode(new GitHubBudgetExceeded(800)))),
              ) as GitHubError,
            ),
        }),
        new Reads(),
      );
      yield* deliver(REPO, { left: 50 }).pipe(Effect.provideService(GitHub, gh));
      expect(yield* q.outbox(10)).toEqual(before);
    }).pipe(Effect.provide(run.layer));
  });
});
