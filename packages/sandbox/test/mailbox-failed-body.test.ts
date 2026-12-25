import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as J from "../src/job.ts";
import * as M from "../src/mailbox.ts";
import * as R from "../src/runner.ts";

it.effect("cancels an unread body before answering a part-store failure", () =>
  Effect.gen(function* () {
    const request: J.Request = {
      requesterTag: "queue",
      installationId: 7,
      repoId: 42,
      requesterId: "w1",
      prNumber: 5,
      expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
      task: "fix",
      params: { failures: [{ name: "test", details: "1 test failed" }] },
      agent: true,
      publishMode: "move",
      trunk: "main",
      trunkSha: "7".repeat(40),
      base: null,
      upstream: null,
      update: "rebase",
      settings: {
        provider: "anthropic",
        model: "claude-opus-5-5",
        effort: "medium",
        verify: [],
        settingsUrl: null,
        onPlan: false,
      },
    };
    let job = R.step(undefined, { _tag: "Start", request, digest: "d", attempt: 1 }, 0)
      .job as R.Job;
    job = R.step(job, { _tag: "LeaseAcquired", attempt: 1 }, 0).job as R.Job;
    job = R.step(
      job,
      {
        _tag: "PrRead",
        attempt: 1,
        pr: {
          number: 5,
          baseRepoId: 42,
          baseFullName: "o/r",
          headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
          headRepoId: 42,
          headFullName: "o/r",
          headRef: "feat",
          maintainerCanModify: true,
          title: "t",
          body: "",
        },
      },
      0,
    ).job as R.Job;
    const storage = M.memoryStorage(job, "spec");
    let cancelled = false;
    const body: M.Body = {
      cancel: Effect.sync(() => {
        cancelled = true;
      }),
    };
    const mailbox = yield* M.make(storage, {
      // A store may reject before consuming the body (for example, a storage outage).
      read: () => Effect.succeed(undefined),
      put: () => Effect.fail(new M.PartFailed({ reason: "store unavailable" })),
      delete: () => Effect.void,
    });
    const who = { attempt: 1, run: 1 };
    expect((yield* mailbox.spec(who))._tag).toBe("Spec");
    expect(yield* mailbox.upload(who, "result.json", 1, body)).toMatchObject({
      _tag: "Refused",
      status: 502,
    });
    expect(storage.boxes()[0]).toMatchObject({ open: [], abandoned: [], parts: [] });
    expect(cancelled).toBe(true);
  }),
);
