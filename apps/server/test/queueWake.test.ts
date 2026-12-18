// The wake a route sends after it changes PRs' labels (`RepoQueues.wake`): a door message to the
// repository's object, by GitHub's id, only for a repo whose queue runs; never a failure.
import * as SqliteClient from "@effect/sql-sqlite-node/SqliteClient";
import { RepoName } from "@mergeloop/core";
import { QueueWake } from "@mergeloop/handlers";
import { DoorMessage, type DoorMessageEncoded } from "@mergeloop/webhooks";
import { Batch, migrate, primaryServices, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { QueueUnavailable, RepoQueues } from "../src/RepoQueues.ts";

const OR = Option.getOrThrow(RepoName.parse("o/r"));

/** The objects, as `layerMemory`'s, recording each door message by repository id. */
const recording = (fail = false) => {
  const sent: Array<[number, DoorMessageEncoded]> = [];
  const memory = Effect.runSync(
    Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.layerMemory)),
  );
  const layer = Layer.succeed(
    RepoQueues,
    RepoQueues.of({
      ...memory,
      deliver: (repoId, message) =>
        fail
          ? Effect.fail(new QueueUnavailable({ key: String(repoId), cause: "away" }))
          : Effect.sync(() => {
              sent.push([repoId, message]);
              return { outcome: "applied" as const };
            }),
    }),
  );
  return { sent, layer };
};

const stores = primaryServices.pipe(
  Layer.provideMerge(Layer.effectDiscard(migrate)),
  Layer.provideMerge(Batch.sqlite),
  Layer.provideMerge(SqliteClient.layer({ filename: ":memory:" })),
);

/** `relabeled` of PRs 7 and 8 of repo 501, after `setUp` on the workspace's rows. */
const wake = (
  queues: Layer.Layer<RepoQueues>,
  setUp: (w: Workspaces["Service"]) => Effect.Effect<unknown, unknown>,
  prs: ReadonlyArray<number> = [7, 8],
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* setUp(yield* Workspaces);
      yield* (yield* QueueWake).relabeled(1, { repoId: 501, name: OR }, prs);
    }).pipe(
      Effect.provide(RepoQueues.wake.pipe(Layer.provideMerge(queues), Layer.provideMerge(stores))),
    ),
  );

const on = (w: Workspaces["Service"]) => w.setHasConfig(1, { repoId: 501, name: OR }, true, 0);

describe("the queue's wake after a route relabels PRs", () => {
  it("hands the object of a repo whose queue runs a door message marking each PR", async () => {
    const r = recording();
    await wake(r.layer, on);
    expect(r.sent.map(([id]) => id)).toEqual([501]);
    const message = Schema.decodeSync(DoorMessage)(r.sent[0]?.[1] as DoorMessageEncoded);
    expect(message).toMatchObject({
      delivery: "",
      repoId: 501,
      installationId: 1,
      changes: [
        { kind: "pr", number: 7 },
        { kind: "pr", number: 8 },
      ],
      labelChanged: [],
    });
    expect(message.repo.toString()).toBe("o/r");
    const facts: ReadonlyArray<Option.Option<unknown>> = [
      message.pushed,
      message.labeled,
      message.forkLabeled,
      message.unlabeled,
    ];
    expect(facts.map(Option.isNone)).toEqual([true, true, true, true]);
  });

  it("sends nothing for a repo whose queue does not run, or that we hold no row of", async () => {
    const off = recording();
    await wake(off.layer, (w) => w.setHasConfig(1, { repoId: 501, name: OR }, false, 0));
    const none = recording();
    await wake(none.layer, () => Effect.void);
    expect([off.sent, none.sent]).toEqual([[], []]);
  });

  it("sends nothing when it names no PR, though the repo's queue runs", async () => {
    const r = recording();
    await wake(r.layer, on, []);
    expect(r.sent).toEqual([]);
  });

  it("never fails: an object that does not answer leaves the PRs to their webhooks", async () => {
    await expect(wake(recording(true).layer, on)).resolves.toBeUndefined();
  });
});
