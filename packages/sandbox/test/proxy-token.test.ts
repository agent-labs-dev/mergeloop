// The attempt's token for the model proxy: one per attempt, kept across its runs, let go by its
// revoke or a later one's, and read back only for its own attempt.
import { describe, expect, it } from "@effect/vitest";
import * as P from "../src/proxyToken.ts";
import type * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";

/** A record of `attempt` whose JobBox run 1 is booting, its time far off. */
const running = (attempt: number): R.Job =>
  ({
    request: requestOf("review"),
    digest: "d",
    attempt,
    acceptedAt: 0,
    runs: 1,
    checks: 0,
    phase: {
      _tag: "Running",
      run: 1,
      bootDeadline: 60_000,
      deadline: null,
      fetched: false,
      starts: 0,
    },
  }) as unknown as R.Job;

const DONE: R.Result = { _tag: "Output", output: "o" };

describe("the attempt's token for the model proxy", () => {
  it("is kept across the attempt's runs, and new for a new attempt", () => {
    const first = P.heldFor(undefined, 1);
    expect(first.attempt).toBe(1);
    expect(P.heldFor(first, 1)).toBe(first);
    const next = P.heldFor(first, 2);
    expect(next.attempt).toBe(2);
    expect(next.token).not.toBe(first.token);
  });

  it("is kept by a revoke only while its attempt's JobBox runs, before its result", () => {
    const held: P.Held = { attempt: 2, token: "fake-proxy-2" };
    expect(P.revoked(held, running(2))).toBe(held);
    const reported = { ...running(2), phase: { ...running(2).phase, ending: DONE } } as R.Job;
    expect(P.revoked(held, reported)).toBeUndefined();
    expect(P.revoked(held, running(3))).toBeUndefined();
    expect(
      P.revoked(held, { ...running(2), phase: { _tag: "Stopping" } } as unknown as R.Job),
    ).toBe(undefined);
    expect(P.revoked(held, undefined)).toBeUndefined();
    expect(P.revoked(undefined, running(2))).toBeUndefined();
  });

  it("calls no more once its run has reported, before the revoke", () => {
    const held: P.Held = { attempt: 2, token: "fake-proxy-2" };
    const reported = { ...running(2), phase: { ...running(2).phase, ending: DONE } } as R.Job;
    expect(P.accessOf(reported, held, { attempt: 2, run: 1 }, 0)).toMatchObject({
      token: "fake-proxy-2",
      running: false,
    });
  });

  it("is read back only for its own attempt, with that attempt's record", () => {
    const held: P.Held = { attempt: 2, token: "fake-proxy-2" };
    const caller = { attempt: 2, run: 1 };
    expect(P.accessOf(running(2), held, caller, 0)).toMatchObject({
      token: "fake-proxy-2",
      running: true,
      deadline: 60_000,
    });
    // A token left from an earlier attempt is not the record's attempt's.
    expect(P.accessOf(running(2), { attempt: 1, token: "fake-proxy-1" }, caller, 0)).toBe(
      undefined,
    );
    // A caller of an attempt the record is no longer at reads nothing, its token or not.
    expect(P.accessOf(running(3), held, caller, 0)).toBeUndefined();
    expect(P.accessOf(undefined, held, caller, 0)).toBeUndefined();
    expect(P.accessOf(running(2), undefined, caller, 0)).toBeUndefined();
  });
});
