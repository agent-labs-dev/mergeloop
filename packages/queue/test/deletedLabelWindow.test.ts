import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import { Fake } from "./support/FakeGitHub.ts";

const repo = { owner: "o", name: "r" } as unknown as RepoName;
const number = 1 as PrNumber;

describe("the fake's deleted label timeline", () => {
  it.effect("fillsTheLast20FromSurvivingEventsWhenDeletedEventsAreDropped", () =>
    Effect.gen(function* () {
      const fake = new Fake((s) => {
        s.addPr(number);
        s.pr(number).labels = [];
        s.pr(number).labelEvents = [];
        s.deletedLabelEvents = "dropped";
      });
      const gh = fake.service();
      for (let i = 0; i < 6; i++) yield* gh.addLabel(repo, number, `keep-${i}`);
      const surviving = [...(yield* gh.pullRequest(repo, number)).labelEvents];
      for (let i = 0; i < 10; i++) {
        yield* gh.addLabel(repo, number, "deleted");
        yield* gh.removeLabel(repo, number, "deleted");
      }
      expect((yield* gh.pullRequest(repo, number)).labelEvents).toHaveLength(20);
      fake.state.deleteLabel("deleted");
      expect((yield* gh.pullRequest(repo, number)).labelEvents).toEqual(surviving);
      expect(
        (yield* gh.snapshot(repo, {
          trigger: "keep-0",
          priority: "priority",
          failed: "failed",
        })).labeled[0]?.labelEvents,
      ).toEqual(surviving);
    }),
  );
});
