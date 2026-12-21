// A repository's object has one name, made in one place: `RepoQueues`, from GitHub's id of the
// repository. Every method takes that id, and nothing else addresses an object.
import type * as Cloudflare from "@alchemy.run/cloudflare";
import { type PrNumber, RepoName } from "@mergeloop/core";
import { QueueLanes } from "@mergeloop/handlers";
import type { DoorMessageEncoded } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, expectTypeOf, it } from "vitest";
import type RepoQueue from "../src/RepoQueue.ts";
import { PROBE_OBJECT } from "../src/RepoQueue.ts";
import { RepoQueues } from "../src/RepoQueues.ts";

/** A namespace whose stubs answer anything, recording the names asked for. */
const namespace = () => {
  const names: Array<string> = [];
  const stub = new Proxy({}, { get: () => () => Effect.succeed({}) });
  const ns = {
    getByName: (name: string) => {
      names.push(name);
      return stub;
    },
  } as unknown as Cloudflare.DurableObject<RepoQueue>;
  return {
    names,
    queues: Effect.runSync(Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.durable(ns)))),
  };
};

const message: DoorMessageEncoded = {
  delivery: "d",
  repoId: 42,
  repo: { owner: "o", name: "r" },
  installationId: 7,
  changes: [],
  pushed: null,
  labeled: null,
  forkLabeled: null,
  unlabeled: null,
  labelChanged: [],
};

describe("RepoQueues", () => {
  it("names every repository's object from its id alone", async () => {
    const { names, queues } = namespace();
    await Effect.runPromise(queues.wake(42));
    await Effect.runPromise(queues.status(42));
    await Effect.runPromise(queues.deliver(42, message));
    await Effect.runPromise(queues.door(42));
    await Effect.runPromise(queues.lanes(42, Option.getOrThrow(RepoName.parse("o/r"))));
    await Effect.runPromise(queues.read(42, Option.getOrThrow(RepoName.parse("o/r")), [1]));
    await Effect.runPromise(queues.events(42, Option.none(), 10));
    expect(names).toEqual(Array.from({ length: 7 }, () => "repo:42"));
    await Effect.runPromise(queues.probe);
    expect(names.at(-1)).toBe(PROBE_OBJECT);
  });

  it("hands an author's retry to the repository's object as asked", async () => {
    const asked: Array<unknown> = [];
    const ns = {
      getByName: () => ({
        retryForAuthor: (...args: ReadonlyArray<unknown>) => {
          asked.push(["run", ...args]);
          return Effect.succeed(true);
        },
        retryPostForAuthor: (...args: ReadonlyArray<unknown>) => {
          asked.push(args);
          return Effect.succeed("done");
        },
      }),
    } as unknown as Cloudflare.DurableObject<RepoQueue>;
    const queues = Effect.runSync(
      Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.durable(ns))),
    );
    expect(
      await Effect.runPromise(queues.retryPostForAuthor(42, 7, "a".repeat(40), "release", 3)),
    ).toBe("done");
    expect(
      await Effect.runPromise(queues.retryForAuthor(42, 7, "b".repeat(40), "release", 3)),
    ).toBe(true);
    expect(asked).toEqual([
      [42, 7, "a".repeat(40), "release", 3],
      ["run", 42, 7, "b".repeat(40), "release", 3],
    ]);
  });

  it("takes only a repository id: a number, never a string", () => {
    expectTypeOf<Parameters<RepoQueues["Service"]["wake"]>>().toEqualTypeOf<[repoId: number]>();
    expectTypeOf<Parameters<RepoQueues["Service"]["status"]>>().toEqualTypeOf<[repoId: number]>();
    expectTypeOf<Parameters<RepoQueues["Service"]["door"]>>().toEqualTypeOf<[repoId: number]>();
    expectTypeOf<Parameters<RepoQueues["Service"]["deliver"]>[0]>().toEqualTypeOf<number>();
  });

  it("addresses nothing for an id that is no repository's", async () => {
    const { names, queues } = namespace();
    for (const id of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
      const exits = [
        await Effect.runPromiseExit(queues.wake(id)),
        await Effect.runPromiseExit(queues.status(id)),
        await Effect.runPromiseExit(queues.deliver(id, message)),
        await Effect.runPromiseExit(queues.door(id)),
        await Effect.runPromiseExit(queues.lanes(id, Option.getOrThrow(RepoName.parse("o/r")))),
        await Effect.runPromiseExit(queues.read(id, Option.getOrThrow(RepoName.parse("o/r")), [1])),
        await Effect.runPromiseExit(queues.events(id, Option.none(), 10)),
      ];
      expect(
        exits.map((e: Exit.Exit<unknown, unknown>) => Exit.isFailure(e)),
        String(id),
      ).toEqual([true, true, true, true, true, true, true]);
    }
    expect(names).toEqual([]);
  });
});

describe("the objects' namespace", () => {
  it("is addressed in RepoQueues alone", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../src/", import.meta.url);
    // Every way a namespace addresses an object: by name, by an id from a name or a string.
    const addressing = readdirSync(dir).filter(
      (f) =>
        f.endsWith(".ts") &&
        /\.(getByName|idFromName|idFromString|newUniqueId)\(/.test(
          readFileSync(new URL(f, dir), "utf8"),
        ),
    );
    // `SandboxPort.ts` addresses the runners' namespace, the Sandbox's, never the repos';
    // `LoginRenewals.ts` the login writers, by installation, never a repo's object.
    expect(addressing).toEqual(["LoginRenewals.ts", "RepoQueues.ts", "SandboxPort.ts"]);
  });
});

describe("the queue route's lanes", () => {
  const OR = Option.getOrThrow(RepoName.parse("o/r"));
  const lanesOver = (queues: Layer.Layer<RepoQueues>) =>
    Effect.runPromiseExit(
      Effect.flatMap(QueueLanes, (l) => l.ofRepo(42, OR)).pipe(
        Effect.provide(RepoQueues.lanes.pipe(Layer.provide(queues))),
      ),
    );

  it("asks the repository's object by its id, under the name the route asked by", async () => {
    const asked: Array<string> = [];
    const view = { repo: "o/r", trunk: "main", entries: [], batch: null };
    const queues = Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        ...Effect.runSync(Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.layerMemory))),
        lanes: (repoId, repo) =>
          Effect.sync(() => {
            asked.push(`${repoId} ${repo.toString()}`);
            return [view];
          }),
      }),
    );
    expect(await lanesOver(queues)).toEqual(Exit.succeed([view]));
    expect(asked).toEqual(["42 o/r"]);
  });

  it("hands an author's retry to the repository's object as the route asked it", async () => {
    const asked: Array<ReadonlyArray<unknown>> = [];
    const queues = Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        ...Effect.runSync(Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.layerMemory))),
        retryForAuthor: (...args) =>
          Effect.as(
            Effect.sync(() => asked.push(["run", ...args])),
            true,
          ),
        retryPostForAuthor: (...args) =>
          Effect.as(
            Effect.sync(() => asked.push(["post", ...args])),
            "done" as const,
          ),
      }),
    );
    const retried = await Effect.runPromise(
      Effect.flatMap(QueueLanes, (l) =>
        Effect.all([
          l.retryForAuthor(42, 7 as PrNumber, "h", "release", 3),
          l.retryPostForAuthor(42, 7 as PrNumber, "h", "release", 3),
        ]),
      ).pipe(Effect.provide(RepoQueues.lanes.pipe(Layer.provide(queues)))),
    );
    expect(retried).toEqual([true, "done"]);
    expect(asked).toEqual([
      ["run", 42, 7, "h", "release", 3],
      ["post", 42, 7, "h", "release", 3],
    ]);
  });

  it("fails, saying which, when the object does not answer", async () => {
    const exit = await lanesOver(RepoQueues.layerUnavailable);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("QueueLanesFailed");
    expect(JSON.stringify(exit)).toContain('"repoId":42');
  });
});

describe("a PR's status, read of its repository's object", () => {
  const OR = Option.getOrThrow(RepoName.parse("o/r"));
  const readOver = (queues: Layer.Layer<RepoQueues>) =>
    Effect.runPromiseExit(
      Effect.flatMap(QueueLanes, (l) => l.read(42, OR, [4, 5])).pipe(
        Effect.provide(RepoQueues.lanes.pipe(Layer.provide(queues))),
      ),
    );

  it("asks the object by its id, under the name asked by, for the PRs asked", async () => {
    const asked: Array<string> = [];
    const answer = { lanes: [], exits: [{ pr: 4, outcome: "merged", detail: "abc", at: "t" }] };
    const queues = Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        ...Effect.runSync(Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.layerMemory))),
        read: (repoId, repo, prs) =>
          Effect.sync(() => {
            asked.push(`${repoId} ${repo.toString()} ${prs.join(",")}`);
            return answer;
          }),
      }),
    );
    expect(await readOver(queues)).toEqual(Exit.succeed(answer));
    expect(asked).toEqual(["42 o/r 4,5"]);
  });

  it("fails, saying which, when the object does not answer", async () => {
    const exit = await readOver(RepoQueues.layerUnavailable);
    expect(JSON.stringify(exit)).toContain("QueueLanesFailed");
    expect(JSON.stringify(exit)).toContain('"repoId":42');
  });
});

describe("a repo's events, read of its object", () => {
  const eventsOver = (queues: Layer.Layer<RepoQueues>) =>
    Effect.runPromiseExit(
      Effect.flatMap(QueueLanes, (l) => l.events(42, Option.some(4), 10)).pipe(
        Effect.provide(RepoQueues.lanes.pipe(Layer.provide(queues))),
      ),
    );

  it("asks the object by its id, for the PR and as many as asked", async () => {
    const asked: Array<string> = [];
    const event = { pr: 4, at: "t", kind: "enqueued", message: "" };
    const queues = Layer.succeed(
      RepoQueues,
      RepoQueues.of({
        ...Effect.runSync(Effect.service(RepoQueues).pipe(Effect.provide(RepoQueues.layerMemory))),
        events: (repoId, pr, limit) =>
          Effect.sync(() => {
            asked.push(`${repoId} ${Option.getOrNull(pr)} ${limit}`);
            return [event];
          }),
      }),
    );
    expect(await eventsOver(queues)).toEqual(Exit.succeed([event]));
    expect(asked).toEqual(["42 4 10"]);
  });

  it("fails, saying which, when the object does not answer", async () => {
    const exit = await eventsOver(RepoQueues.layerUnavailable);
    expect(JSON.stringify(exit)).toContain("QueueLanesFailed");
  });
});
