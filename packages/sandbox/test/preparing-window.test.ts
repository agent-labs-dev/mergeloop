// The preparing Publisher's window to create objects, as the runner holds it: its write token minted
// with its read token as it starts, and given only from its `fetched` (which closes the read
// window in the same step) to its report, then revoked. None for a caller not its live run, and
// nothing at all for a preparing run that has no spec to be given.
import { describe, expect, it } from "@effect/vitest";
import { Gate } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness, RESTACK, requestOf } from "../src/testing.ts";

const caller = { attempt: 1, run: 1 };

/** A rebase's preparing Publisher started, its tokens in custody, and the runner over it. */
const started = Effect.gen(function* () {
  const h = harness();
  const runner = yield* JR.make(h.storage, h.alarm, h.ports);
  yield* runner.start(requestOf("rebase"));
  yield* runner.settled;
  const job = h.s.job as R.Job;
  expect(R.stateOf(job)).toBe("Preparing:booting");
  const on = (host: string) => ({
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
  const ask = (host: string, method: string, url: string) =>
    Gate.decide(on(host), { method, url, headers: [] });
  const blob = ask("api.github.com", "POST", "https://api.github.com/repos/o/r/git/blobs");
  const fetched = ask(
    "job.mergeloop.internal",
    "POST",
    "http://job.mergeloop.internal/jobs/self/fetched",
  );
  const report = ask(
    "job.mergeloop.internal",
    "POST",
    "http://job.mergeloop.internal/jobs/self/files/result.json",
  );
  return { h, runner, blob, fetched, report };
});

describe("the preparing Publisher's window to create objects", () => {
  it.effect("is given only from its fetched to its report, then revoked", () =>
    Effect.gen(function* () {
      const { h, runner, blob, fetched, report } = yield* started;
      expect(blob).toMatchObject({ _tag: "Allow", row: "P3", credential: "write" });
      expect(h.minted).toEqual(["fake-read-1", "fake-write-2"]);
      // Before its fetch is over: no token.
      expect(yield* runner.grant(caller, blob, true)).toEqual({ _tag: "Refused" });
      // Its fetched: the read window closes, this one opens.
      expect(yield* runner.grant(caller, fetched, false)).toEqual({ _tag: "Pass" });
      // The mailbox then takes it, which owes the closed window's revoke.
      yield* runner.publisherFetched(1, 1);
      yield* runner.settled;
      expect(h.revoked).toEqual(["fake-read-1"]);
      expect(yield* runner.grant(caller, blob, true)).toEqual({
        _tag: "Inject",
        credential: "write",
        token: "fake-write-2",
      });
      // None for another attempt's caller, or a run not started.
      expect(yield* runner.grant({ attempt: 2, run: 1 }, blob, true)).toEqual({ _tag: "Refused" });
      expect(yield* runner.grant({ attempt: 1, run: 2 }, blob, true)).toEqual({ _tag: "Refused" });
      // Its report: the window closes, its token revoked, and none given after.
      expect(yield* runner.grant(caller, report, false)).toEqual({ _tag: "Pass" });
      expect(yield* runner.grant(caller, blob, true)).toEqual({ _tag: "Refused" });
      yield* runner.prepared(1, 1, { _tag: "Conflict" });
      yield* runner.settled;
      expect(h.revoked).toEqual(["fake-read-1", "fake-write-2"]);
    }),
  );

  it.effect(
    "is never opened for a preparing run with no spec to be given, which never starts",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        // A stack layer over the PR's own branch: its spec would fetch one ref twice, and is
        // not written.
        const layer = {
          base: "feat",
          upstream: "c".repeat(40),
          baseSha: "c".repeat(40),
          ontoRef: RESTACK,
        };
        expect((yield* runner.start(requestOf("rebase", layer)))._tag).toBe("Accepted");
        yield* runner.settled;
        expect([h.minted, h.started]).toEqual([[], []]);
        expect(h.s.job?.phase).toMatchObject({ result: { failure: "NotStarted" } });
      }),
  );
});
