// The runner's custody of its runs' tokens, as its shell keeps it: a container's start mints the
// tokens its run's windows need and writes them beside the record before the container starts, and
// the job's revoke revokes every token custody owes before it is done.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import type * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import type * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";

const pr: J.Pr = {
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
};
type Start = Extract<R.Command, { _tag: "StartContainer" }>;

/** A job of `task` at its first container's start, and that start. */
const atStart = (task: J.Task) => {
  const now = Date.now();
  let s = R.step(
    undefined,
    { _tag: "Start", request: requestOf(task), digest: "d", attempt: 1 },
    now,
  );
  s = R.step(s.job, { _tag: "LeaseAcquired", attempt: 1 }, now);
  s = R.step(s.job, { _tag: "PrRead", attempt: 1, pr }, now);
  const start = s.effects.find((e): e is Start => e._tag === "StartContainer");
  if (start === undefined || s.job === undefined) throw new Error("no start");
  return { job: s.job, start };
};

/** A shell over in-memory storage, with each port's calls counted, and what each answers given. */
const shell = (
  job: R.Job | undefined,
  answers: {
    mint?: () => Effect.Effect<JR.Answer<C.Tokens, undefined>>;
    revoke?: (token: string) => JR.Answer;
  } = {},
) => {
  const s = { job, ledger: undefined as C.Ledger | undefined };
  const calls = {
    mint: [] as Array<ReadonlyArray<string>>,
    revoke: [] as Array<string>,
    started: 0,
  };
  let ledgerAtStart: C.Ledger | undefined;
  const fake = (c: string, n: number) => ({
    token: `fake-${c}-${n}`,
    expiresAt: Date.now() + 3_600_000,
  });
  const storage = {
    job: Effect.sync(() => s.job),
    custody: Effect.sync(() => s.ledger),
    putCustody: (l: C.Ledger) =>
      Effect.sync(() => {
        s.ledger = l;
      }),
    transaction: <A, E>(e: Effect.Effect<A, E>) => e,
  } as unknown as JR.Storage;
  const ports = {
    containers: {
      start: () =>
        Effect.sync(() => {
          calls.started++;
          ledgerAtStart = s.ledger;
          return JR.Did();
        }),
    },
    credentials: {
      mint: (need: ReadonlyArray<C.Credential>) => {
        calls.mint.push(need);
        return (
          answers.mint?.() ??
          Effect.succeed(
            JR.Did(Object.fromEntries(need.map((c, i) => [c, fake(c, i)])) as C.Tokens),
          )
        );
      },
      revoke: (token: string) =>
        Effect.sync(() => {
          calls.revoke.push(token);
          return answers.revoke?.(token) ?? JR.Did();
        }),
    },
    revoke: () => Effect.succeed(JR.Did()),
  } as unknown as JR.Ports;
  const world = JR.world(ports, storage);
  return { s, calls, world, ledgerAtStart: () => ledgerAtStart };
};

describe("a container's start", () => {
  it("mints its run's tokens and writes them before the container starts", async () => {
    const { job, start } = atStart("fix");
    const sh = shell(job);
    const event = await Effect.runPromise(sh.world.run(start, job));
    expect(event).toEqual({ _tag: "ContainerStarted", attempt: 1, run: start.run });
    expect(sh.calls.mint).toEqual([["read"]]);
    expect(sh.calls.started).toBe(1);
    const at = sh.ledgerAtStart();
    expect(at?.runs.map((k) => [k.attempt, k.run])).toEqual([[1, start.run]]);
    expect(at?.runs[0]?.state.creds.read).toMatchObject({ _tag: "Held", token: "fake-read-0" });
  });

  it("mints a Publisher's read and its write when it publishes, only its read when it prepares", async () => {
    const { job, start } = atStart("rebase");
    expect(start.container).toBe("publisher");
    const sh = shell(job);
    await Effect.runPromise(sh.world.run(start, job));
    expect(sh.calls.mint).toEqual([["read"]]);
    const publishing = { ...job, phase: { ...job.phase, _tag: "Publishing" } } as R.Job;
    const sh2 = shell(publishing);
    await Effect.runPromise(sh2.world.run(start, publishing)).catch(() => undefined);
    expect(sh2.calls.mint).toEqual([["read", "write"]]);
  });

  it("does not mint again when custody already holds its run's tokens", async () => {
    const { job, start } = atStart("fix");
    const sh = shell(job);
    await Effect.runPromise(sh.world.run(start, job));
    await Effect.runPromise(sh.world.run(start, job));
    expect(sh.calls.mint).toHaveLength(1);
    expect(sh.calls.started).toBe(2);
  });

  it("is not started when GitHub refuses the mint, and nothing is kept", async () => {
    const { job, start } = atStart("fix");
    const sh = shell(job, { mint: () => Effect.succeed(JR.DidNot()) });
    expect(await Effect.runPromise(sh.world.run(start, job))).toEqual({
      _tag: "NotStarted",
      attempt: 1,
      run: start.run,
    });
    expect(sh.calls.started).toBe(0);
    expect(sh.s.ledger).toBeUndefined();
  });

  it.effect(
    "is not started when the mint takes past a port's time; what it mints late is owed",
    () =>
      Effect.gen(function* () {
        const { job, start } = atStart("fix");
        const late = yield* Deferred.make<JR.Answer<C.Tokens, undefined>>();
        const sh = shell(job, { mint: () => Deferred.await(late) });
        const running = yield* Effect.forkChild(sh.world.run(start, job));
        yield* TestClock.adjust(JR.PORT_MS);
        expect(yield* Fiber.join(running)).toEqual({
          _tag: "NotStarted",
          attempt: 1,
          run: start.run,
        });
        expect(sh.calls.started).toBe(0);
        expect(sh.s.ledger).toBeUndefined();
        yield* Deferred.succeed(late, JR.Did({ read: { token: "fake-late", expiresAt: 9e15 } }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(sh.s.ledger?.loose.map((t) => t.token)).toEqual(["fake-late"]);
      }),
  );

  it("keeps the tokens only as owed when the record moved on while they were minted", async () => {
    const { job, start } = atStart("fix");
    // A later attempt took the record while the mint ran: this start is not its own.
    const sh = shell({ ...job, attempt: 2 });
    expect(await Effect.runPromise(sh.world.run(start, job))).toEqual({
      _tag: "NotStarted",
      attempt: 1,
      run: start.run,
    });
    expect(sh.calls.started).toBe(0);
    expect(sh.s.ledger?.runs).toEqual([]);
    expect(sh.s.ledger?.loose.map((t) => t.token)).toEqual(["fake-read-0"]);
  });
});

describe("the job's revoke", () => {
  it("revokes every token its runs hold or owe, and stays owed while one is not revoked", async () => {
    const { job, start } = atStart("fix");
    let refuse = true;
    const sh = shell(job, { revoke: () => (refuse ? JR.Unknown : JR.Did()) });
    await Effect.runPromise(sh.world.run(start, job));
    const revoke: R.Command = { _tag: "Revoke", attempt: 1 };
    const first = await Effect.runPromiseExit(sh.world.run(revoke as never, job));
    expect(first._tag).toBe("Failure");
    expect(sh.calls.revoke).toEqual(["fake-read-0"]);
    refuse = false;
    expect(await Effect.runPromise(sh.world.run(revoke as never, job))).toBeUndefined();
    expect(sh.calls.revoke).toEqual(["fake-read-0", "fake-read-0"]);
    expect(sh.s.ledger?.runs).toEqual([]);
    // Nothing is owed now: a third revoke revokes nothing.
    await Effect.runPromise(sh.world.run(revoke as never, job));
    expect(sh.calls.revoke).toHaveLength(2);
  });
});
