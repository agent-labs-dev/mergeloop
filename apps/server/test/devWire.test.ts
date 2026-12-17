// The dev wire carries what the queue's seams carry: the queue's own scenarios run here with
// every GitHub call's arguments, and every answer or error, sent through `DevWire` and back, as
// a dev stack's object sends them to the test's fakes. A value the wire changed or refused fails
// the scenario that carried it.
import { GitHubBudgetExceeded, GitHubFailed, isBudgetExceeded } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { Fake } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { Scripted } from "../../../packages/queue/test/support/Scripted.ts";
import { decode, encode, Uncarried } from "../src/DevWire.ts";

const wire = <A>(value: A): A => decode(JSON.parse(JSON.stringify(encode(value)))) as A;
const carried = { calls: 0, errors: 0 };

const over = <A, E>(call: Effect.Effect<A, E>) =>
  call.pipe(
    Effect.map((a) => wire(a)),
    Effect.mapError((e) => {
      carried.errors += 1;
      return wire(e);
    }),
  );

const service = Fake.prototype.service;
Fake.prototype.service = function (this: Fake) {
  const real = service.call(this) as unknown as Record<string, unknown>;
  const sent: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(real)) {
    sent[name] =
      typeof value === "function"
        ? (...args: ReadonlyArray<unknown>) => {
            carried.calls += 1;
            return over(
              (value as (...a: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown>)(
                ...wire(args),
              ),
            );
          }
        : value;
  }
  return sent as unknown as ReturnType<typeof service>;
};
const start = Scripted.prototype.start;
Scripted.prototype.start = function (this: Scripted, job) {
  carried.calls += 1;
  return over(start.call(this, wire(job)));
};

describe("the dev wire", () => {
  it("carries each kind of value as it was", () => {
    const at = new Date(Date.UTC(2026, 11, 10)).getTime();
    for (const value of [
      Option.none(),
      Option.some({ a: [1, Option.some("x")], b: undefined }),
      { nested: { deep: [null, true, "s", 1.5] } },
    ]) {
      expect(wire(value)).toEqual(value);
    }
    expect(JSON.stringify(encode(at))).toBe(String(at));
  });

  // A spent budget has `GitHubFailed`'s tag; it crosses as itself, with its limit, never as the
  // plain failure it extends.
  it("carries a spent budget as one", () => {
    const back = wire(new GitHubBudgetExceeded(800));
    expect(isBudgetExceeded(back)).toBe(true);
    expect((back as GitHubBudgetExceeded).limit).toBe(800);
    expect(isBudgetExceeded(wire(new GitHubFailed({ reason: "502" })))).toBe(false);
  });

  // Any other class under a carried error's tag would cross as its parent: refused.
  it("refuses another subclass of an error it carries", () => {
    class Other extends GitHubFailed {}
    expect(() => encode(new Other({ reason: "x" }))).toThrow(Uncarried);
  });

  it("refuses what it cannot carry rather than lose it", () => {
    expect(() => encode(new Map())).toThrow(Uncarried);
    expect(() => encode({ $: "spoof" })).toThrow(Uncarried);
    expect(() => decode({ $: "spoof" })).toThrow(Uncarried);
    expect(() => encode(1n)).toThrow(Uncarried);
  });
});

// The scenarios, each call through the wire.
await import("../../../packages/queue/test/loopRules.test.ts");
await import("../../../packages/queue/test/stacks.test.ts");
await import("../../../packages/queue/test/forks.test.ts");
await import("../../../packages/queue/test/labels.test.ts");
await import("../../../packages/queue/test/unportedSteps.test.ts");
await import("../../../packages/queue/test/hardening.test.ts");

describe("the dev wire under the scenarios", () => {
  it("carried their calls, and their errors", () => {
    expect(carried.calls).toBeGreaterThan(1000);
    expect(carried.errors).toBeGreaterThan(10);
  });
});
