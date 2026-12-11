// A repository's object has one name, made in one place: `RepoQueues`, from GitHub's id of the
// repository. Every method takes that id, and nothing else addresses an object.
import type * as Cloudflare from "@alchemy.run/cloudflare";
import type { DoorMessageEncoded } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
    expect(names).toEqual(["repo:42", "repo:42", "repo:42", "repo:42"]);
    await Effect.runPromise(queues.probe);
    expect(names.at(-1)).toBe(PROBE_OBJECT);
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
      ];
      expect(
        exits.map((e: Exit.Exit<unknown, unknown>) => Exit.isFailure(e)),
        String(id),
      ).toEqual([true, true, true, true]);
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
    expect(addressing).toEqual(["RepoQueues.ts"]);
  });
});
