// Not in the Rust suite: a PR's label events, as the PR read asks for them and reads them back.
// `fixtures/labelEvents.json` is GitHub's answer for a real PR, recorded; the queue's fake GitHub
// is held to the same recording (`packages/queue/test/labelEventsContract.test.ts`).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { GitHubFailed } from "../src/errors.ts";
import { GitHub } from "../src/GitHub.ts";
import * as Q from "../src/graphql/queries.ts";
import type { Json } from "../src/wire/json.ts";
import { readPullRequest } from "../src/wire/pullRequestNode.ts";
import { repo, serve } from "./support/fake.ts";

const recorded = JSON.parse(
  readFileSync(join(import.meta.dirname, "fixtures", "labelEvents.json"), "utf8"),
) as { labelEvents: { nodes: Array<Json> } };

/** A PR node with the fields the read requires, and `extra`. */
const node = (extra: { [k: string]: Json }): Json => ({
  number: 377,
  state: "MERGED",
  title: "t",
  body: "",
  isDraft: false,
  isCrossRepository: false,
  reviewDecision: null,
  baseRefName: "main",
  headRefName: "b",
  headRefOid: "h",
  labels: { nodes: [] },
  url: "u",
  createdAt: "2026-12-02T15:00:00Z",
  additions: 0,
  deletions: 0,
  changedFiles: 0,
  author: null,
  latestOpinionatedReviews: { nodes: [] },
  reviewRequests: { nodes: [] },
  commits: { nodes: [] },
  ...extra,
});

describe("a PR's label events", () => {
  it("theReadAsksForTheLast20LabelEventsOfThePr", () => {
    expect(Q.LABEL_EVENTS).toBe(20);
    expect(Q.PR_FIELDS).toContain(
      "labelEvents: timelineItems(last: 20, itemTypes: [LABELED_EVENT, UNLABELED_EVENT])",
    );
  });

  it("aRecordedTimelineReadsAsEachEventItsLabelAndItsTime", () => {
    const pr = readPullRequest(node({ labelEvents: recorded.labelEvents }));
    expect(pr.labelEvents).toEqual([
      { kind: "labeled", label: "mergepatrol", at: Date.parse("2026-12-02T15:49:56Z") },
      { kind: "unlabeled", label: "mergepatrol", at: Date.parse("2026-12-02T16:25:46Z") },
      { kind: "labeled", label: "mergepatrol:failed", at: Date.parse("2026-12-02T16:25:47Z") },
      { kind: "labeled", label: "mergepatrol", at: Date.parse("2026-12-02T16:26:47Z") },
      { kind: "unlabeled", label: "mergepatrol", at: Date.parse("2026-12-02T16:45:09Z") },
    ]);
  });

  // Not recorded: GitHub's schema gives every event a label and its list nullable items, and what
  // a deleted label leaves on a timeline is for a live check to record. Whatever comes back that
  // is not an event of a named label keeps its place as one the read cannot tell, and the rest of
  // the PR reads as ever.
  describe("what it cannot read keeps its place, and the PR reads", () => {
    const [first = null, ...rest] = recorded.labelEvents.nodes;
    const at = (o: Json, extra: { [k: string]: Json }) => ({
      ...(o as { [k: string]: Json }),
      ...extra,
    });
    const cases: ReadonlyArray<[string, Json]> = [
      ["a null item", null],
      ["an event with no label", at(first, { label: null })],
      ["an event whose label has no name", at(first, { label: {} })],
      ["an event whose label is named nothing", at(first, { label: { name: "" } })],
      ["an item of another kind", { __typename: "ClosedEvent", createdAt: "2026-12-02T15:49:56Z" }],
      ["an item with no kind", at(first, { __typename: null })],
      ["an event with no time", at(first, { createdAt: null })],
      ["an event at no time", at(first, { createdAt: "x" })],
      ["a string", "LabeledEvent"],
    ];
    for (const [what, item] of cases) {
      it(`${what} reads as one it cannot tell`, () => {
        const pr = readPullRequest(node({ labelEvents: { nodes: [item, ...rest] } }));
        expect(pr.number).toBe(377);
        expect(pr.labelEvents).toHaveLength(5);
        expect(pr.labelEvents[0]).toEqual({ kind: "unreadable" });
        expect(pr.labelEvents[1]).toEqual({
          kind: "unlabeled",
          label: "mergepatrol",
          at: Date.parse("2026-12-02T16:25:46Z"),
        });
      });
    }

    for (const [what, list] of [
      ["no list", { nodes: null }],
      ["a list that is not one", { nodes: {} }],
      ["no connection", null],
      ["a connection that is not one", 7],
    ] as ReadonlyArray<[string, Json]>) {
      it(`${what} reads as a timeline it cannot tell`, () => {
        const pr = readPullRequest(node({ labelEvents: list }));
        expect(pr.number).toBe(377);
        expect(pr.labelEvents).toEqual([{ kind: "unreadable" }]);
      });
    }
  });

  it("aReadWithoutLabelEventsHasNone", () => {
    expect(readPullRequest(node({})).labelEvents).toEqual([]);
  });

  // GitHub nulls an item whose non-null field it cannot fill, and says so beside the data.
  describe("an error GitHub reports inside the label events", () => {
    const answer = (errors: Json) =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: node({
              labelEvents: { nodes: [null, ...recorded.labelEvents.nodes.slice(1)] },
            }),
            defaultBranchRef: { name: "main", rules: { nodes: [] } },
            codeowners0: null,
            codeowners1: null,
            codeowners2: null,
          },
        },
        errors,
      });
    const read = (errors: Json) => {
      const fake = serve([[200, "", answer(errors)]]);
      return Effect.provide(
        GitHub.use((gh) => gh.pullRequest(repo(), 377)),
        fake.layer,
      );
    };
    const inside = (i: number) => ({
      message: "Cannot return null for non-nullable field LabeledEvent.label",
      path: ["repository", "pullRequest", "labelEvents", "nodes", i, "label"],
    });

    it.effect("leavesThatItemOneItCannotTellAndThePrRead", () =>
      Effect.gen(function* () {
        const pr = yield* read([inside(0)]);
        expect(pr.number).toBe(377);
        expect(pr.labelEvents[0]).toEqual({ kind: "unreadable" });
        expect(pr.labelEvents).toHaveLength(5);
      }),
    );

    it.effect("failsTheReadBesideAnyOtherError", () =>
      Effect.gen(function* () {
        const failed = yield* Effect.flip(
          read([inside(0), { message: "x", path: ["repository", "pullRequest", "files"] }]),
        );
        expect(failed).toBeInstanceOf(GitHubFailed);
        const pathless = yield* Effect.flip(read([inside(0), { message: "x" }]));
        expect(pathless).toBeInstanceOf(GitHubFailed);
      }),
    );
  });
});
