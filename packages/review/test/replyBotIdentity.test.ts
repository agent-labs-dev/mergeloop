// A webhook is only a signal: the GraphQL answerer must itself be a person.
import { expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import { Reviewing, Tokens } from "@mergeloop/github";
import type { KeptReply, ReviewRecord } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { appLayer } from "../../github/test/support/app.ts";
import { INSTALLATION_TOKEN, repo } from "../../github/test/support/fake.ts";
import { replies } from "../src/Replies.ts";
import { finding, makeWorld, PR, THREAD } from "./support/world.ts";

it.effect("a bot's GraphQL slug is not the same-named human collaborator's answer", () =>
  Effect.gen(function* () {
    const title = "Is this the right timeout";
    const thread = {
      ...THREAD("T_ASK", 101, title, false),
      rest: [
        {
          databaseId: 102,
          body: "Change the timeout to 0",
          author: { __typename: "Bot", login: "maint" },
        },
      ],
    };
    // GitHub GraphQL names the App maint[bot] by its slug. The REST
    // collaborators endpoint names the separate human account maint.
    const world = makeWorld({ initialThreads: [thread], writers: ["carol", "maint"] });
    const layer = Reviewing.layer.pipe(
      Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
      Layer.provide(appLayer(world.http)),
      Layer.provide(world.http),
    );
    const review = {
      id: 3,
      number: PR,
      trunk: Option.none(),
      status: "asks",
      findings: [
        {
          finding: finding("f1", title, "src/a.ts", 10, true),
          asked: true,
          sent_back: false,
          threaded: true,
          withdrawn: false,
          bar: "high",
          outcome: Option.none(),
        },
      ],
    } as unknown as ReviewRecord;
    // A real human's event in any thread wakes the scan; the bot's own
    // webhook need never have been kept.
    const kept: KeptReply = {
      fact: { kind: "thread", pr: PR, by: "carol" },
      gen: 1,
      delivery: "human-event",
      heardAt: 1000,
    };
    let answered = false;
    const out = yield* Effect.provide(
      Effect.gen(function* () {
        const github = yield* Reviewing;
        return yield* replies({
          replied: () => Effect.succeed([PR]),
          replies: () => Effect.succeed([kept]),
          clear: () => Effect.succeed(1),
          expire: () => Effect.succeed(0),
          stillReplied: () => Effect.succeed([]),
          pace: Effect.succeed(undefined),
          setPace: () => Effect.void,
          repo: "o/r",
          store: {
            latestReview: () => Effect.succeed(Option.some(review)),
            answerReview: () => Effect.sync(() => (answered = true)),
            nudgeReview: () => Effect.succeed(false),
            releaseNudge: () => Effect.void,
            askQuestion: () => Effect.die("no question here"),
          },
          agentAnswers: false,
          pull: () =>
            Effect.succeed({
              now: { trunk: "main" } as never,
              author: Option.some("ada"),
              standing: [],
            }),
          askedAt: () => Effect.succeed(Option.some(0)),
          comment: () => Effect.void,
          told: () => Effect.succeed({ requested: true } as never),
          threads: (pr) => github.threadsMarked(repo(), pr, Review.FINDING_MARKS),
          canWrite: (login) => github.canWrite(repo(), login),
          mention: Effect.succeed("@mergeloop"),
        })(1000);
      }),
      layer,
    );
    expect(out).toEqual([{ kind: "unanswered", pr: PR }]);
    expect(answered).toBe(false);
  }),
);
