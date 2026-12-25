// A rebase the preparing Publisher found clean, as the runner takes its report: the branch moved
// from the PR's head to the head it created, or not at all when that is the PR's own head, or for
// a stack layer, which only creates; a PR head moved meanwhile refusing the move; a creation it
// rejected, or one GitHub refused part-way (no report), ending the job with no move.
// And its window to create objects, route by route: none before its fetched, none after its report.
import { describe, expect, it } from "@effect/vitest";
import { Gate } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness, PR, RESTACK, requestOf } from "../src/testing.ts";

const caller = { attempt: 1, run: 1 };
const CREATED = "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1";

/** A rebase's preparing Publisher, fetched; GitHub's branch as `branch` reads it. */
const fetched = (branch: () => string = () => PR.headSha, request = requestOf("rebase")) =>
  Effect.gen(function* () {
    const h = harness();
    const updates: Array<string> = [];
    const runner = yield* JR.make(h.storage, h.alarm, {
      ...h.ports,
      github: {
        ...h.ports.github,
        updateBranch: (i) =>
          Effect.sync(() => {
            updates.push(`${i.ref} ${i.expectedOld}->${i.newSha}`);
            // GitHub's update is leased on the head it expects.
            return branch() === i.expectedOld ? JR.Did() : JR.DidNot();
          }),
        branchSha: () => Effect.sync(() => JR.Did(branch())),
      },
    });
    yield* runner.start(request);
    yield* runner.settled;
    yield* runner.publisherFetched(1, 1);
    yield* runner.settled;
    return { h, runner, updates };
  });

const result = (job: R.Job | undefined) =>
  job !== undefined && "result" in job.phase ? job.phase.result : undefined;

describe("a clean rebase's report", () => {
  it.effect("moves the branch from the PR's head to the head created", () =>
    Effect.gen(function* () {
      const { h, runner, updates } = yield* fetched();
      yield* runner.prepared(1, 1, { _tag: "Clean", created: CREATED });
      yield* runner.settled;
      expect(updates).toEqual([`refs/heads/feat ${PR.headSha}->${CREATED}`]);
      expect(result(h.s.job)).toEqual({ _tag: "Output", output: CREATED });
    }),
  );

  it.effect(
    "of a stack layer ends with the commit it created, moving nothing: its stack moves together",
    () =>
      Effect.gen(function* () {
        const layer = requestOf("rebase", {
          publishMode: "createOnly",
          base: "layer-1",
          upstream: "b".repeat(40),
          baseSha: "b".repeat(40),
          ontoRef: RESTACK,
        });
        const { h, runner, updates } = yield* fetched(undefined, layer);
        yield* runner.prepared(1, 1, { _tag: "Clean", created: CREATED });
        yield* runner.settled;
        expect(updates).toEqual([]);
        expect(h.s.owed.map((o) => o.command._tag)).not.toContain("UpdateBranch");
        expect(result(h.s.job)).toEqual({ _tag: "Output", output: CREATED });
      }),
  );

  it.effect("of a PR already on its trunk moves nothing, and tells its head as a move would", () =>
    Effect.gen(function* () {
      const { h, runner, updates } = yield* fetched();
      yield* runner.prepared(1, 1, { _tag: "Clean", created: PR.headSha });
      yield* runner.settled;
      expect(updates).toEqual([]);
      expect(h.s.owed.map((o) => o.command._tag)).not.toContain("UpdateBranch");
      expect(result(h.s.job)).toEqual({ _tag: "Output", output: PR.headSha });
    }),
  );

  it.effect(
    "is refused when the PR's head moved meanwhile: nothing moved, the head moved told",
    () =>
      Effect.gen(function* () {
        const pushed = "d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2d2";
        const { h, runner, updates } = yield* fetched(() => pushed);
        yield* runner.prepared(1, 1, { _tag: "Clean", created: CREATED });
        yield* runner.settled;
        yield* TestClock.adjust(R.TICK_MS);
        yield* runner.alarm;
        yield* runner.settled;
        expect(updates).toEqual([`refs/heads/feat ${PR.headSha}->${CREATED}`]);
        expect(result(h.s.job)).toMatchObject({ _tag: "Failure", failure: "HeadMoved" });
      }),
  );

  it.effect(
    "of a stack layer not on the layer below as it is now ends the job with no JobBox",
    () =>
      Effect.gen(function* () {
        const layer = requestOf("rebase", {
          publishMode: "createOnly",
          base: "layer-1",
          upstream: "b".repeat(40),
          baseSha: "b".repeat(40),
          ontoRef: RESTACK,
        });
        const { h, runner, updates } = yield* fetched(undefined, layer);
        const reason =
          "#5 does not sit on the layer below as it is now: restack it onto that layer";
        yield* runner.prepared(1, 1, { _tag: "Rejected", reason });
        yield* runner.settled;
        expect(result(h.s.job)).toEqual({ _tag: "Failure", failure: "Rejected", reason });
        expect(h.started).toEqual(["publisher 1/1"]);
        expect(updates).toEqual([]);
        expect(h.revoked).toEqual(["fake-read-1", "fake-write-2"]);
      }),
  );

  it.effect("rejected by creation ends the job rejected, saying why, with no move", () =>
    Effect.gen(function* () {
      const { h, runner, updates } = yield* fetched();
      const reason = "the PR has no changes left after the rebase";
      yield* runner.prepared(1, 1, { _tag: "Rejected", reason });
      yield* runner.settled;
      expect(updates).toEqual([]);
      expect(result(h.s.job)).toEqual({ _tag: "Failure", failure: "Rejected", reason });
      expect(h.revoked).toEqual(["fake-read-1", "fake-write-2"]);
    }),
  );

  it.effect(
    "never comes when GitHub refused creation part-way: the job is lost, nothing moved",
    () =>
      Effect.gen(function* () {
        // The Publisher made some objects, then stopped with no report: none of them is on a ref,
        // and the runner moves none to them.
        const { h, runner, updates } = yield* fetched();
        // Its container found stopped, on the ticks that check it.
        for (let i = 0; i < 6 && result(h.s.job) === undefined; i++) {
          yield* TestClock.adjust(R.TICK_MS);
          yield* runner.alarm;
          yield* runner.settled;
        }
        expect(updates).toEqual([]);
        expect(result(h.s.job)).toMatchObject({ _tag: "Failure", failure: "Lost" });
        expect(h.revoked).toEqual(["fake-read-1", "fake-write-2"]);
      }),
  );
});

describe("the preparing Publisher's window, for every object it creates", () => {
  it.effect("opens at its fetched and closes at its report", () =>
    Effect.gen(function* () {
      const h = harness();
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("rebase"));
      yield* runner.settled;
      const job = h.s.job as R.Job;
      const props = (host: string) => ({
        ...C.propsOf(
          job,
          {
            _tag: "StartContainer",
            attempt: 1,
            run: 1,
            container: "publisher",
            inactivityTimeoutMs: 1,
          },
          "fake-runner-key",
        ),
        host,
      });
      const ask = (host: string, url: string) =>
        Gate.decide(props(host), { method: "POST", url, headers: [] });
      const creations = ["blobs", "trees", "commits"].map((kind) =>
        ask("api.github.com", `https://api.github.com/repos/o/r/git/${kind}`),
      );
      const mailbox = (path: string) =>
        ask("job.mergeloop.internal", `http://job.mergeloop.internal/jobs/self/${path}`);
      const granted = () =>
        Effect.forEach(creations, (c) => Effect.map(runner.grant(caller, c, true), (g) => g._tag));
      for (const c of creations) expect(c).toMatchObject({ _tag: "Allow", row: "P3" });
      expect(yield* granted()).toEqual(["Refused", "Refused", "Refused"]);
      yield* runner.grant(caller, mailbox("fetched"), false);
      yield* runner.publisherFetched(1, 1);
      yield* runner.settled;
      expect(yield* granted()).toEqual(["Inject", "Inject", "Inject"]);
      yield* runner.grant(caller, mailbox("files/result.json"), false);
      expect(yield* granted()).toEqual(["Refused", "Refused", "Refused"]);
      yield* runner.prepared(1, 1, { _tag: "Clean", created: CREATED });
      yield* runner.settled;
      expect(yield* granted()).toEqual(["Refused", "Refused", "Refused"]);
    }),
  );
});
