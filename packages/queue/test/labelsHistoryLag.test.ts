import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { GitHub } from "@mergeloop/github";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { deliver } from "../src/Outbox.ts";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

describe("a longer label history that lags the PR read", () => {
  it.effect("waitsInsteadOfOverridingThePersonWhoseEventTheOlderReadOmits", () => {
    const run = Run.new(new Fake((s) => s.addPr(1)));
    return Effect.provide(
      Effect.gen(function* () {
        const q = yield* QueueStore;
        const store = yield* RepoStore;
        const base = run.gh.service();
        const n = 1 as PrNumber;
        const before = yield* base.labelHistory(REPO, n, 100);
        const after = before.labelEventCount ?? 0;
        yield* seed(
          store.transaction(
            q.enqueue(
              {
                pr: n,
                op: { op: "label", pr: n, change: "remove", label: TRIGGER },
                label: { decided: 0, after },
              },
              0,
            ),
          ),
        );
        const live = run.gh.state.pr(n);
        live.labels = [];
        live.labels = [TRIGGER];
        for (let i = 0; i < 25; i++) {
          live.labels = [TRIGGER, ...(i % 2 === 0 ? ["bug"] : [])];
        }
        const current = yield* base.pullRequest(REPO, n);
        yield* seed(store.transaction(q.sawLabels([[n, current.labelEventCount ?? 0]], 0)));
        let lookedBack = false;
        const gh = GitHub.of({
          ...base,
          labelHistory: () =>
            Effect.sync(() => {
              lookedBack = true;
              return before;
            }),
        });
        yield* deliver(REPO, { left: 10 }).pipe(Effect.provideService(GitHub, gh));
        expect(lookedBack).toBe(true);
        expect(run.labels(n)).toContain(TRIGGER);
        const [write] = yield* q.labelEffects;
        expect(Option.isNone(write?.delivered ?? Option.some(0))).toBe(true);
        expect((yield* q.outbox(10)).length).toBe(1);
      }),
      run.layer,
    );
  });
});
