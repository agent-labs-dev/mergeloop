// What the Sandbox Worker's stack builds the runners and the proxy over: the proxy's credential,
// the workspace's of the installation the props' runner holds; each image's client over the
// object's one container, with no environment of the image's own; and the runner's word of its
// job's installation.
import { describe, expect, it } from "@effect/vitest";
import { RuntimeContext } from "alchemy/RuntimeContext";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as JO from "../src/JobRunnerObject.ts";
import * as JSO from "../src/JobSlotsObject.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";
import * as W from "../src/Worker.ts";

describe("the proxy's credential", () => {
  const key = Redacted.make("fake-api-key");
  const over = (installation: number | undefined, looked: Array<string>, asked: Array<string>) =>
    W.credentialOf(
      {
        getByName: (k) => {
          looked.push(k);
          return { installation: () => Effect.succeed(installation) };
        },
      },
      (id, provider) =>
        Effect.sync(() => {
          asked.push(`${id} ${provider}`);
          return { kind: "apiKey" as const, key };
        }),
    );

  it.effect("is the workspace's of the installation the key's runner holds, at each call", () =>
    Effect.gen(function* () {
      const looked: Array<string> = [];
      const asked: Array<string> = [];
      const credential = over(12, looked, asked);
      expect(yield* credential("k1", "openai")).toEqual({ kind: "apiKey", key });
      yield* credential("k1", "anthropic");
      expect(looked).toEqual(["k1", "k1"]);
      expect(asked).toEqual(["12 openai", "12 anthropic"]);
    }),
  );

  it.effect("is none, the workspace not asked, where the runner holds no job", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      expect(yield* over(undefined, [], asked)("k1", "openai")).toBeNull();
      expect(asked).toEqual([]);
    }),
  );

  it.effect("fails where the runner cannot be reached, the workspace not asked", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const credential = W.credentialOf(
        {
          getByName: () => {
            throw new Error("no stub");
          },
        },
        () => Effect.sync(() => void asked.push("asked")).pipe(Effect.as(null)),
      );
      yield* Effect.flip(credential("k1", "openai"));
      expect(asked).toEqual([]);
    }),
  );
});

describe("each image's client", () => {
  it.effect(
    "starts its own image in the object's container, with no environment but its start's",
    () =>
      Effect.gen(function* () {
        const starts: Array<{ image?: string; env?: Record<string, string> }> = [];
        const container = {
          running: false,
          images: { JobBox: "img-jobbox", Publisher: "img-publisher" },
          start: (options: { image?: string; env?: Record<string, string> }) => {
            starts.push(options);
          },
        };
        // What Alchemy binds for a Container's starts sits in the Worker's env; the clients never
        // read it.
        const clients = JO.clientsOf(
          { raw: { container } as never },
          {
            jobbox: "JobBox",
            publisher: "Publisher",
          },
        );
        yield* Effect.ignore(clients.jobbox.start({ env: {} } as never));
        yield* Effect.ignore(clients.publisher.start({ env: {} } as never));
        expect(starts.map((s) => [s.image, s.env])).toEqual([
          ["img-jobbox", {}],
          ["img-publisher", {}],
        ]);
      }).pipe(Effect.provideService(RuntimeContext, {} as never)),
  );
});

describe("the runner's word of its job's installation", () => {
  it.effect("is the held job's request's, read at each call, and none with none held", () =>
    Effect.gen(function* () {
      let job: R.Job | undefined;
      const installation = JO.installationOf({ job: Effect.sync(() => job) });
      expect(yield* installation()).toBeUndefined();
      const request = requestOf("rebase");
      job = { request } as unknown as R.Job;
      expect(yield* installation()).toBe(request.installationId);
    }),
  );
});

describe("the slots' cron", () => {
  it.effect("runs one round of the one object's reconcile, by its name", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const round = JSO.round({
        getByName: (name) => ({
          reconcile: () => Effect.sync(() => void asked.push(name)).pipe(Effect.as({} as never)),
        }),
      });
      expect(asked).toEqual([]);
      yield* round;
      expect(asked).toEqual([JSO.NAME]);
    }),
  );
});
