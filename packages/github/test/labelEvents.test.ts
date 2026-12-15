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
      "labelEvents: timelineItems(last: 20, itemTypes: [LABELED_EVENT, UNLABELED_EVENT]) { totalCount nodes",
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

  // Not recorded: the recording above predates the selection of `id` and `actor`. These are
  // written as GitHub's schema gives them: every event has an `id`; `actor` names a bot by its
  // slug, with `__typename` `Bot`.
  describe("where an event falls and who made it", () => {
    const event = (extra: { [k: string]: Json }): Json => ({
      __typename: "LabeledEvent",
      createdAt: "2026-12-02T15:49:56Z",
      label: { name: "mergeloop" },
      ...extra,
    });
    const read = (nodes: ReadonlyArray<Json>, bot?: string) =>
      readPullRequest(node({ labelEvents: { nodes: [...nodes] } }), bot).labelEvents;

    it("anEventCarriesItsNodeId", () => {
      expect(read([event({ id: "LE_1" })])).toEqual([
        { kind: "labeled", label: "mergeloop", at: Date.parse("2026-12-02T15:49:56Z"), id: "LE_1" },
      ]);
    });

    it("anEventOfThisAppsBotIsTheAppsByItsSlugOrItsLoginInAnyCase", () => {
      const bot = "mergeloop[bot]";
      for (const login of ["mergeloop", "MergeLoop", "mergeloop[bot]"]) {
        const [e] = read([event({ id: "x", actor: { __typename: "Bot", login } })], bot);
        expect(e).toMatchObject({ byApp: true });
      }
    });

    it("anEventOfAPersonAnotherBotOrNoActorIsNotTheApps", () => {
      const bot = "mergeloop[bot]";
      const events = read(
        [
          event({ id: "1", actor: { __typename: "User", login: "mergeloop" } }),
          event({ id: "2", actor: { __typename: "Bot", login: "dependabot" } }),
          event({ id: "3", actor: null }),
          event({ id: "4" }),
        ],
        bot,
      );
      for (const e of events) expect(e).not.toHaveProperty("byApp");
      // Without the App's login, no event is the App's.
      const [e] = read([event({ id: "5", actor: { __typename: "Bot", login: "mergeloop" } })]);
      expect(e).not.toHaveProperty("byApp");
    });

    it("anEventWithAnEmptyIdHasNoPlace", () => {
      const [e] = read([event({ id: "" })]);
      expect(e).not.toHaveProperty("id");
    });

    it("aReadCountsThePrsLabelEventsInAll", () => {
      const pr = (count: Json) =>
        readPullRequest(node({ labelEvents: { totalCount: count, nodes: [event({ id: "1" })] } }));
      expect(pr(47).labelEventCount).toBe(47);
      expect(pr(0).labelEventCount).toBe(0);
      for (const bad of [null, -1, 1.5, "47"] as ReadonlyArray<Json>) {
        expect(pr(bad)).not.toHaveProperty("labelEventCount");
      }
      expect(readPullRequest(node({})).labelEventCount).toBeUndefined();
    });

    it("anItemOfALabelGoneKeepsItsPlace", () => {
      expect(read([event({ id: "LE_9", label: null })])).toEqual([
        { kind: "unreadable", id: "LE_9" },
      ]);
    });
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

    it.effect("readsTheAppsLoginOnlyForALabelEventABotMade", () =>
      Effect.gen(function* () {
        const prOf = (actor: Json) =>
          JSON.stringify({
            data: {
              repository: {
                pullRequest: node({
                  labelEvents: {
                    nodes: [
                      {
                        __typename: "LabeledEvent",
                        id: "LE_1",
                        createdAt: "2026-12-02T15:49:56Z",
                        actor,
                        label: { name: "mergeloop" },
                      },
                    ],
                  },
                }),
                defaultBranchRef: { name: "main", rules: { nodes: [] } },
                codeowners0: null,
                codeowners1: null,
                codeowners2: null,
              },
            },
          });
        const person = serve([[200, "", prOf({ __typename: "User", login: "a" })]]);
        const read = yield* Effect.provide(
          GitHub.use((gh) => gh.pullRequest(repo(), 377)),
          person.layer,
        );
        expect(read.labelEvents[0]).not.toHaveProperty("byApp");
        expect(person.lines()).toHaveLength(1);
        const bot = serve([
          [200, "", prOf({ __typename: "Bot", login: "mergeloop" })],
          [200, "", JSON.stringify({ slug: "mergeloop" })],
        ]);
        const ours = yield* Effect.provide(
          GitHub.use((gh) => gh.pullRequest(repo(), 377)),
          bot.layer,
        );
        expect(ours.labelEvents[0]).toMatchObject({ byApp: true, id: "LE_1" });
        expect(bot.lines()[1]).toBe("GET /app");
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

describe("a PR's label history, read further back", () => {
  const history = (nodes: Array<Json>, totalCount: number) =>
    JSON.stringify({
      data: { repository: { pullRequest: { labelEvents: { totalCount, nodes } } } },
    });
  const event = (i: number): Json => ({
    __typename: "LabeledEvent",
    id: `LE_${i}`,
    createdAt: "2026-12-02T15:49:56Z",
    actor: { __typename: "User", login: "a" },
    label: { name: "bug" },
  });

  it.effect("asksForTheLastEventsItIsToldUpToAPage", () =>
    Effect.gen(function* () {
      const fake = serve([
        [200, "", history([event(1), event(2)], 40)],
        [200, "", history([], 0)],
      ]);
      const read = yield* Effect.provide(
        GitHub.use((gh) => gh.labelHistory(repo(), 377, 35)),
        fake.layer,
      );
      expect(read.labelEventCount).toBe(40);
      expect(read.labelEvents.map((e) => e.id)).toEqual(["LE_1", "LE_2"]);
      yield* Effect.provide(
        GitHub.use((gh) => gh.labelHistory(repo(), 377, 500)),
        fake.layer,
      );
      const asked = fake.calls.map((c) => JSON.parse(c.body) as { variables: { last: number } });
      expect(asked.map((b) => b.variables.last)).toEqual([35, Q.LABEL_HISTORY_MOST]);
      expect(Q.LABEL_HISTORY).toContain("timelineItems(last: $last");
    }),
  );

  it.effect("isNotFoundAsThePrOnlyWhenTheRepoAnswered", () =>
    Effect.gen(function* () {
      const noPr = serve([
        [200, "", JSON.stringify({ data: { repository: { pullRequest: null } } })],
      ]);
      const pr = yield* Effect.flip(
        Effect.provide(
          GitHub.use((gh) => gh.labelHistory(repo(), 377, 30)),
          noPr.layer,
        ),
      );
      expect(pr).toMatchObject({ _tag: "GitHubNotFound", pr: 377 });
      const noRepo = serve([
        [200, "", JSON.stringify({ data: { repository: null } })],
        [200, "", JSON.stringify({ data: { repository: null } })],
      ]);
      for (const read of [
        GitHub.use((gh) => gh.labelHistory(repo(), 377, 30)),
        GitHub.use((gh) => gh.pullRequest(repo(), 377)),
      ]) {
        const e = yield* Effect.flip(Effect.provide(read, noRepo.layer));
        expect(e._tag).toBe("GitHubNotFound");
        expect(e._tag === "GitHubNotFound" && e.pr).toBeUndefined();
      }
    }),
  );
});
