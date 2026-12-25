import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Fake } from "./support/FakeGitHub.ts";

const repo = { owner: "o", name: "r" } as unknown as RepoName;
const number = 1 as PrNumber;

describe("the fake's merge hook", () => {
  for (const mode of ["immediate", "pending", "lostReply", "eviction"] as const) {
    it.effect(`runsTheEffectWhenTheMergeLands_${mode}`, () =>
      Effect.gen(function* () {
        let runs = 0;
        const fake = new Fake((s) => {
          s.addPr(number);
          s.onMerge = Option.some(() =>
            Effect.sync(() => {
              runs += 1;
            }),
          );
          if (mode === "pending") s.mergePending = 1;
          if (mode === "lostReply") s.mergeFails = Option.some("after");
          if (mode === "eviction") s.mergeHangs = Option.some("merged");
        });
        const gh = fake.service();
        const sha = fake.state.head(number);
        if (mode === "lostReply" || mode === "eviction") {
          yield* Effect.exit(gh.merge(repo, number, sha, "merge"));
        } else {
          const outcome = yield* gh.merge(repo, number, sha, "merge");
          if (outcome.kind === "pending") {
            expect(runs).toBe(0);
            const merged = yield* gh.mergeStatus(repo, number, sha, outcome.uuid);
            expect(merged.kind).toBe("merged");
            yield* gh.mergeStatus(repo, number, sha, outcome.uuid);
          }
        }
        expect(fake.state.merged).toEqual([number]);
        expect(runs).toBe(1);
      }),
    );
  }
});
