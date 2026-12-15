// The fake GitHub's label events held to the real client's reading of GitHub's answers. The
// label changes of a real PR's recorded timeline (`packages/github/test/fixtures/labelEvents.json`)
// are made through the fake's own calls at their recorded times, and its read of the PR must equal
// what the client's reader (`readPullRequest`) makes of the recording. The shapes nobody has
// recorded yet (more than 20 events, and what a deleted label leaves) are written as GitHub's
// schema allows them, each read both ways.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber, RepoName } from "@mergeloop/core";
import { type PullRequest, readPullRequest } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import { type DeletedLabelEvents, Fake } from "./support/FakeGitHub.ts";

type Json = Parameters<typeof readPullRequest>[0];

interface Node {
  readonly __typename: "LabeledEvent" | "UnlabeledEvent";
  readonly createdAt: string;
  readonly label: { readonly name: string };
}

const recorded = (
  JSON.parse(
    readFileSync(
      join(import.meta.dirname, "..", "..", "github", "test", "fixtures", "labelEvents.json"),
      "utf8",
    ),
  ) as { labelEvents: { nodes: ReadonlyArray<Node> } }
).labelEvents.nodes;

const repo = { owner: "o", name: "r" } as unknown as RepoName;

/** GitHub's JSON of PR 1 with `labelEvents`, and the fields the reader requires. */
const node = (labelEvents: Json): Json => ({
  number: 1,
  state: "OPEN",
  title: "t",
  body: "",
  isDraft: false,
  isCrossRepository: true,
  reviewDecision: null,
  baseRefName: "main",
  headRefName: "pr-1",
  headRefOid: "pr-1-v0",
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
  labelEvents,
});

/** What the client reads of `nodes`, GitHub's answer for the PR's label events. */
// The recording predates the read of each event's `id` and `actor`. Its changes are made here
// through the fake's own calls, as the App makes them: each node is read as GitHub's schema gives
// an event of this App's bot, and the ids, which GitHub gives and the recording has none of, are
// held apart (`placed`).
const BOT = "mergeloop[bot]";
const real = (nodes: ReadonlyArray<Json>): ReadonlyArray<PullRequest.LabelEvent> =>
  readPullRequest(
    node({
      nodes: nodes.map((n) =>
        n !== null && typeof n === "object" && !Array.isArray(n)
          ? { ...n, actor: { __typename: "Bot", login: "mergeloop" } }
          : n,
      ),
    }),
    BOT,
  ).labelEvents;

/** `events` without their ids, which `placed` checks. */
const unplaced = (events: ReadonlyArray<PullRequest.LabelEvent>) =>
  events.map(({ id: _, ...rest }) => rest);

/** A fake whose PR 1 is a fork with no labels and no events, its clock at `start`. */
const fakeAt = (start: number) => {
  const clock = { now: start };
  const fake = new Fake((s) => {
    s.clock = { currentTimeMillisUnsafe: () => clock.now };
    s.addForkPr(1);
    s.pr(1).labels = [];
    s.pr(1).labelEvents = [];
  });
  return { fake, clock, gh: fake.service() };
};

/** The recorded changes, made through the fake's calls at their times plus `offset` ms. */
const replay = (offset: number) =>
  Effect.gen(function* () {
    const { fake, clock, gh } = fakeAt(Date.parse(recorded[0]?.createdAt ?? "") - 60_000);
    for (const e of recorded) {
      clock.now = Date.parse(e.createdAt) + offset;
      yield* e.__typename === "LabeledEvent"
        ? gh.addLabel(repo, 1 as PrNumber, e.label.name)
        : gh.removeLabel(repo, 1 as PrNumber, e.label.name);
    }
    return { fake, gh };
  });

const events = (gh: ReturnType<Fake["service"]>) =>
  Effect.map(gh.pullRequest(repo, 1 as PrNumber), (pr) => unplaced(pr.labelEvents));

describe("the fake's label events", () => {
  it.effect("placesEachEventByAnIdOfItsOwnKeptOnEveryRead", () =>
    Effect.gen(function* () {
      const { gh } = yield* replay(0);
      const ids = (yield* gh.pullRequest(repo, 1 as PrNumber)).labelEvents.map((e) => e.id);
      expect(new Set(ids).size).toBe(recorded.length);
      expect(ids.every((id) => id !== undefined)).toBe(true);
      yield* gh.addLabel(repo, 1 as PrNumber, "bug");
      const again = (yield* gh.pullRequest(repo, 1 as PrNumber)).labelEvents.map((e) => e.id);
      expect(again.slice(0, -1)).toEqual(ids);
      expect(ids).not.toContain(again.at(-1));
    }),
  );

  it.effect("areTheClientsReadingOfTheRecordedTimeline", () =>
    Effect.gen(function* () {
      const { gh } = yield* replay(0);
      expect(yield* events(gh)).toEqual(real(recorded as unknown as ReadonlyArray<Json>));
    }),
  );

  it.effect("areToTheSecondAsGitHubsAre", () =>
    Effect.gen(function* () {
      const { gh } = yield* replay(999);
      expect(yield* events(gh)).toEqual(real(recorded as unknown as ReadonlyArray<Json>));
    }),
  );

  // As GitHub's `last: 20` is assumed to answer, until the live check records it.
  it.effect("areTheLast20OldestFirst", () =>
    Effect.gen(function* () {
      const start = Date.parse("2026-12-02T15:00:00Z");
      const { clock, gh } = fakeAt(start);
      const made: Array<Node> = [];
      for (let i = 0; i < 26; i++) {
        clock.now = start + i * 1000;
        const on = i % 2 === 0;
        yield* on
          ? gh.addLabel(repo, 1 as PrNumber, "mergeloop")
          : gh.removeLabel(repo, 1 as PrNumber, "mergeloop");
        made.push({
          __typename: on ? "LabeledEvent" : "UnlabeledEvent",
          createdAt: new Date(clock.now).toISOString().replace(".000Z", "Z"),
          label: { name: "mergeloop" },
        });
      }
      expect(yield* events(gh)).toEqual(real(made.slice(-20) as unknown as ReadonlyArray<Json>));
    }),
  );

  // What a deleted label leaves, each way GitHub's schema allows, read by the client and by the
  // fake told to answer so.
  const deleted: ReadonlyArray<[DeletedLabelEvents, (n: Node) => Json | undefined]> = [
    ["dropped", () => undefined],
    ["kept", (n) => n as unknown as Json],
    ["null", () => null],
    ["unnamed", (n) => ({ ...n, label: null }) as unknown as Json],
  ];
  for (const [mode, shown] of deleted) {
    it.effect(`areTheClientsReadingOfADeletedLabel_${mode}`, () =>
      Effect.gen(function* () {
        const { fake, gh } = yield* replay(0);
        fake.state.deletedLabelEvents = mode;
        fake.state.deleteLabel("mergepatrol:failed");
        const answer = recorded.flatMap((n) => {
          if (n.label.name !== "mergepatrol:failed") return [n as unknown as Json];
          const s = shown(n);
          return s === undefined ? [] : [s];
        });
        expect(yield* events(gh)).toEqual(real(answer));
      }),
    );
  }
});
