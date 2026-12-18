// The tokens the runner's own GitHub calls use, held in its custody one per stretch of the record
// that makes them (`C.Stretch`): minted once for the stretch and reused while good, written to the
// ledger before the first call uses it, owed a revoke once the record leaves the stretch however it
// leaves, and replaced near its expiry; a read never on the move's token; and none held while a
// container of the job could be given one.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import * as C from "../src/custody.ts";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness, PR, requestOf } from "../src/testing.ts";
import { commitOf } from "./support/custody.ts";

const CREATED = "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1";

/** `signal`, or a failure naming what `fiber` answered, if it ends first. */
const signalled = <A, E>(signal: Deferred.Deferred<void>, fiber: Fiber.Fiber<A, E>) =>
  Effect.raceFirst(
    Deferred.await(signal),
    Effect.flatMap(Fiber.join(fiber), (a) =>
      Effect.die(new Error(`ended before the signal: ${JSON.stringify(a)}`)),
    ),
  );

/** Waits, a turn at a time, until `done` holds; fails if it never does. */
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let i = 0; i < 1_000 && !done(); i++) yield* Effect.yieldNow;
    if (!done()) return yield* Effect.die(new Error("the condition never held"));
  });

/** Each GitHub call the runner made, with the token it was given and what custody held then. */
interface Call {
  readonly call: "readPr" | "branchSha" | "updateBranch";
  readonly token: string;
  readonly held: string | undefined;
  readonly live: boolean;
}

/**
 * A rebase, its PR read, its preparing Publisher fetched and reporting clean: the record moves the
 * branch. The move answers `Unknown` its first `unknowns` times, then moves it.
 */
const moving = (o: { unknowns?: number; answers?: Parameters<typeof harness>[0] } = {}) =>
  Effect.gen(function* () {
    const h = harness(o.answers);
    const calls: Array<Call> = [];
    let moves = 0;
    let branch = PR.headSha;
    const seen = (call: Call["call"], token: string, stretch: C.Stretch) =>
      Effect.gen(function* () {
        const l = (yield* h.storage.custody) ?? C.EMPTY;
        const now = yield* Clock.currentTimeMillis;
        calls.push({
          call,
          token,
          held: C.heldOf(l, 1, stretch)?.token,
          live: C.live(h.s.job, now) !== undefined,
        });
      });
    const runner = yield* JR.make(h.storage, h.alarm, {
      ...h.ports,
      github: {
        readPr: (_request, token) => Effect.as(seen("readPr", token, "pr"), JR.Did(PR)),
        branchSha: (_ref, token) =>
          Effect.andThen(
            seen("branchSha", token, "branch"),
            Effect.sync(() => JR.Did(branch)),
          ),
        updateBranch: (i, token) =>
          Effect.andThen(
            seen("updateBranch", token, "move"),
            Effect.sync(() => {
              if (moves++ < (o.unknowns ?? 0)) return JR.Unknown;
              branch = i.newSha;
              return JR.Did();
            }),
          ),
      },
    });
    yield* runner.start(requestOf("rebase"));
    yield* runner.settled;
    yield* runner.publisherFetched(1, 1);
    yield* runner.settled;
    yield* runner.prepared(1, 1, { _tag: "Clean", created: CREATED });
    yield* runner.settled;
    /** Nothing owed, nothing held: every token custody learned of revoked or past. */
    const cleared = Effect.map(h.storage.custody, (l) =>
      l === undefined ? true : (l.held ?? []).length === 0 && C.owed(l, 0).length === 0,
    );
    /** The runner's rounds until `done` holds, or a while. */
    const rounds = (done: Effect.Effect<boolean>, n = 60) =>
      Effect.gen(function* () {
        for (let i = 0; i < n && !(yield* done); i++) {
          yield* TestClock.adjust(R.TICK_MS);
          yield* runner.alarm;
          yield* runner.settled;
        }
      });
    return { h, runner, calls, rounds, cleared };
  });

const result = (job: R.Job | undefined) =>
  job !== undefined && "result" in job.phase ? job.phase.result : undefined;

const ended = (h: ReturnType<typeof harness>) => Effect.sync(() => result(h.s.job) !== undefined);

const of = (tokens: ReadonlyArray<string>, need: string) =>
  tokens.filter((t) => t.startsWith(`fake-${need}-`));

describe("a stretch's token", () => {
  it.effect(
    "is minted once for the stretch, reused by each call in it, and revoked once the record leaves it",
    () =>
      Effect.gen(function* () {
        const m = yield* moving({ unknowns: 3 });
        yield* m.rounds(ended(m.h));
        expect(result(m.h.s.job)).toEqual({ _tag: "Output", output: CREATED });
        const moves = m.calls.filter((c) => c.call === "updateBranch");
        expect(moves.length).toBeGreaterThan(1);
        expect(new Set(moves.map((c) => c.token)).size).toBe(1);
        expect(of(m.h.stretchMinted, "pr")).toEqual([
          m.calls.find((c) => c.call === "readPr")?.token,
        ]);
        expect(of(m.h.stretchMinted, "move")).toEqual([moves[0]?.token]);
        // The branch read more than once, and minted for once.
        expect(m.calls.filter((c) => c.call === "branchSha").length).toBeGreaterThan(1);
        expect(of(m.h.stretchMinted, "branch")).toHaveLength(1);
        yield* m.rounds(m.cleared);
        expect([...m.h.stretchRevoked].sort()).toEqual([...m.h.stretchMinted].sort());
        expect(yield* m.cleared).toBe(true);
      }),
  );

  it.effect(
    "is in the ledger before a call uses it, and never held while a container could be given it",
    () =>
      Effect.gen(function* () {
        const m = yield* moving({ unknowns: 1 });
        yield* m.rounds(ended(m.h));
        expect(m.calls.length).toBeGreaterThan(0);
        for (const c of m.calls) {
          expect(c.held, `${c.call} ${c.token}`).toBe(c.token);
          expect(c.live, `${c.call} ${c.token}`).toBe(false);
        }
      }),
  );

  it.effect("a read is never made with the move's token, nor the move with a read's", () =>
    Effect.gen(function* () {
      const m = yield* moving({ unknowns: 2 });
      yield* m.rounds(ended(m.h));
      for (const c of m.calls) {
        const need = c.call === "readPr" ? "pr" : c.call === "branchSha" ? "branch" : "move";
        expect(c.token.startsWith(`fake-${need}-`), `${c.call} ${c.token}`).toBe(true);
      }
    }),
  );

  it.effect(
    "near its expiry is let go of, owed a revoke, and another minted for the next call",
    () =>
      Effect.gen(function* () {
        // Each stretch's token good for six minutes: past one minute, within five of its expiry.
        const m = yield* moving({
          unknowns: 6,
          answers: {
            mintStretch: (stretch, n) =>
              Effect.map(Clock.currentTimeMillis, (now) =>
                JR.Did<JR.Minted>({ token: `fake-${stretch}-${n}`, expiresAt: now + 360_000 }),
              ),
          },
        });
        yield* m.rounds(ended(m.h));
        const moves = [
          ...new Set(m.calls.filter((c) => c.call === "updateBranch").map((c) => c.token)),
        ];
        expect(moves.length).toBeGreaterThan(1);
        yield* m.rounds(m.cleared);
        for (const t of moves) expect(m.h.stretchRevoked).toContain(t);
      }),
  );
});

describe("no path leaves a stretch's token unrevoked", () => {
  it.effect("the move left unknown at its deadline", () =>
    Effect.gen(function* () {
      const m = yield* moving({ unknowns: 100 });
      expect(of(m.h.stretchMinted, "move")).toHaveLength(1);
      yield* m.rounds(ended(m.h));
      expect(result(m.h.s.job)).toMatchObject({ _tag: "Failure", failure: "MoveUnknown" });
      yield* m.rounds(m.cleared);
      expect([...m.h.stretchRevoked].sort()).toEqual([...m.h.stretchMinted].sort());
    }),
  );

  it.effect(
    "the job cancelled while its PR is read: with the token held, or while it is minted, and then never used",
    () =>
      Effect.gen(function* () {
        for (const at of ["held", "minting"] as const) {
          const gate = yield* Deferred.make<void>();
          // Signalled once the read, or its mint, is under way.
          const underway = yield* Deferred.make<void>();
          const h = harness({
            mintStretch: (stretch, n) =>
              at === "minting" && stretch === "pr"
                ? Effect.andThen(
                    Effect.andThen(Deferred.succeed(underway, undefined), Deferred.await(gate)),
                    Effect.map(Clock.currentTimeMillis, (now) =>
                      JR.Did<JR.Minted>({ token: `fake-pr-${n}`, expiresAt: now + 3_600_000 }),
                    ),
                  )
                : undefined,
          });
          const reads: Array<string> = [];
          const runner = yield* JR.make(h.storage, h.alarm, {
            ...h.ports,
            github: {
              ...h.ports.github,
              readPr: (_request, token) =>
                Effect.andThen(
                  Effect.andThen(
                    Effect.sync(() => reads.push(token)),
                    Deferred.succeed(underway, undefined),
                  ),
                  at === "held"
                    ? Effect.as(Deferred.await(gate), JR.Did(PR))
                    : Effect.succeed(JR.Did(PR)),
                ),
            },
          });
          const start = yield* Effect.forkChild(runner.start(requestOf("rebase")));
          // Under way: the read waiting with its token held, or its mint waiting.
          yield* signalled(underway, start);
          expect(h.s.job?.phase._tag, at).toBe("Accepting");
          if (at === "held") expect((yield* h.storage.custody)?.held?.length, at).toBe(1);
          // Stored once it returns: the drain it would run is the start's, still waiting.
          yield* runner.cancel(h.s.job?.digest ?? "");
          yield* Deferred.succeed(gate, undefined);
          yield* runner.settled;
          yield* Fiber.join(start);
          expect(result(h.s.job), at).toMatchObject({ _tag: "Failure", failure: "Cancelled" });
          // Minted meanwhile, it is not used: the record no longer owes the read.
          expect(reads, at).toEqual(at === "held" ? ["fake-pr-1"] : []);
          for (let i = 0; i < 20 && !h.stretchRevoked.includes("fake-pr-1"); i++) {
            yield* TestClock.adjust(R.TICK_MS);
            yield* runner.alarm;
            yield* runner.settled;
          }
          expect(h.stretchRevoked, at).toContain("fake-pr-1");
        }
      }),
  );

  it.effect("the object evicted while it moves: the alarm of the one made again revokes it", () =>
    Effect.gen(function* () {
      const m = yield* moving({ unknowns: 100 });
      const held = (yield* m.h.storage.custody)?.held ?? [];
      expect(held.map((h) => h.stretch)).toContain("move");
      // Made again over the same storage: nothing in memory is left of the first.
      const again = yield* JR.make(m.h.storage, m.h.alarm, {
        ...m.h.ports,
        github: { ...m.h.ports.github, updateBranch: () => Effect.succeed(JR.Did()) },
      });
      for (let i = 0; i < 60 && !(yield* m.cleared); i++) {
        yield* TestClock.adjust(R.TICK_MS);
        yield* again.alarm;
        yield* again.settled;
      }
      expect(result(m.h.s.job)).toEqual({ _tag: "Output", output: CREATED });
      expect([...m.h.stretchRevoked].sort()).toEqual([...m.h.stretchMinted].sort());
    }),
  );

  it.effect("the record purged a week on, its tokens revoked long before", () =>
    Effect.gen(function* () {
      const m = yield* moving();
      yield* m.rounds(ended(m.h));
      yield* m.runner.ack(1);
      yield* m.rounds(Effect.sync(() => m.h.s.job?.phase._tag === "Delivered"));
      yield* TestClock.adjust(R.PURGE_AFTER_MS);
      yield* m.runner.alarm;
      yield* m.runner.settled;
      yield* m.rounds(m.cleared);
      expect(m.h.s.job).toBeUndefined();
      expect(yield* m.cleared).toBe(true);
      expect([...m.h.stretchRevoked].sort()).toEqual([...m.h.stretchMinted].sort());
    }),
  );

  it.effect(
    "a mint answered past its bound, or refused, is owed at once, and its call not made",
    () =>
      Effect.gen(function* () {
        for (const slow of [true, false]) {
          const asked = yield* Deferred.make<void>();
          const h = harness({
            mintStretch: (stretch, n) =>
              stretch !== "pr"
                ? undefined
                : slow
                  ? Effect.as(
                      Effect.andThen(
                        Deferred.succeed(asked, undefined),
                        Effect.sleep(JR.PORT_MS + 1),
                      ),
                      JR.Did<JR.Minted>({
                        token: `fake-pr-${n}`,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                      }),
                    )
                  : Effect.as(
                      Deferred.succeed(asked, undefined),
                      JR.Did<JR.Minted>({
                        token: `fake-pr-${n}`,
                        expiresAt: Number.MAX_SAFE_INTEGER,
                        refused: true,
                      }),
                    ),
          });
          let reads = 0;
          const runner = yield* JR.make(h.storage, h.alarm, {
            ...h.ports,
            github: {
              ...h.ports.github,
              readPr: () =>
                Effect.sync(() => {
                  reads++;
                  return JR.Did(PR);
                }),
            },
          });
          const start = yield* Effect.forkChild(runner.start(requestOf("rebase")));
          // The mint asked (the start's digest, the platform's work, is past); then the clock moved
          // past its bound while the start waits on it, then the alarm's rounds.
          yield* signalled(asked, start);
          if (slow) yield* TestClock.adjust(JR.PORT_MS + 1);
          yield* Fiber.join(start);
          for (let i = 0; i < 40 && !h.stretchRevoked.includes("fake-pr-1"); i++) {
            yield* TestClock.adjust(R.TICK_MS);
            yield* runner.alarm;
            yield* runner.settled;
          }
          // The PR never read with it: the start refused for now, as GitHub not answering.
          expect(reads, `${slow}`).toBe(0);
          expect(h.stretchRevoked, `${slow}`).toContain("fake-pr-1");
        }
      }),
  );
});

describe("a run's token minted refused", () => {
  it.effect("is owed a revoke, and the run's container is not started", () =>
    Effect.gen(function* () {
      const h = harness({
        mint: (credential, n) =>
          Effect.succeed(
            JR.Did<JR.Minted>({
              token: `fake-${credential}-${n}`,
              expiresAt: Number.MAX_SAFE_INTEGER,
              refused: true,
            }),
          ),
      });
      const runner = yield* JR.make(h.storage, h.alarm, h.ports);
      yield* runner.start(requestOf("review"));
      yield* runner.settled;
      expect(h.started).toEqual([]);
      for (let i = 0; i < 10 && !h.revoked.includes("fake-read-1"); i++) {
        yield* TestClock.adjust(R.TICK_MS);
        yield* runner.alarm;
        yield* runner.settled;
      }
      expect(h.revoked).toContain("fake-read-1");
    }),
  );
});

describe("a stretch's token minted", () => {
  it.effect("already past or near its expiry is owed at once and not used", () =>
    Effect.gen(function* () {
      for (const from of [-1, 0, 60_000, C.RENEW_MS]) {
        const h = harness({
          mintStretch: (stretch, n) =>
            stretch === "pr"
              ? Effect.map(Clock.currentTimeMillis, (now) =>
                  JR.Did<JR.Minted>({ token: `fake-pr-${n}`, expiresAt: now + from }),
                )
              : undefined,
        });
        let reads = 0;
        const runner = yield* JR.make(h.storage, h.alarm, {
          ...h.ports,
          github: {
            ...h.ports.github,
            readPr: () =>
              Effect.sync(() => {
                reads++;
                return JR.Did(PR);
              }),
          },
        });
        yield* runner.start(requestOf("rebase"));
        yield* runner.settled;
        expect(reads, `${from}`).toBe(0);
        // Owed though this clock says it is past: GitHub is asked.
        for (let i = 0; i < 10 && !h.stretchRevoked.includes("fake-pr-1"); i++) {
          yield* TestClock.adjust(R.TICK_MS);
          yield* runner.alarm;
          yield* runner.settled;
        }
        expect(h.stretchRevoked, `${from}`).toContain("fake-pr-1");
      }
    }),
  );

  it.effect("to replace one near its expiry: the old one owed even when the new mint fails", () =>
    Effect.gen(function* () {
      let mints = 0;
      const m = yield* moving({
        unknowns: 100,
        answers: {
          mintStretch: (stretch, n) =>
            stretch !== "move"
              ? undefined
              : mints++ === 0
                ? Effect.map(Clock.currentTimeMillis, (now) =>
                    JR.Did<JR.Minted>({ token: `fake-move-${n}`, expiresAt: now + 360_000 }),
                  )
                : Effect.succeed(JR.DidNot()),
        },
      });
      const first = of(m.h.stretchMinted, "move")[0] ?? "";
      expect(first).not.toBe("");
      yield* m.rounds(
        Effect.sync(() => m.h.stretchRevoked.includes(first) || m.h.s.job?.phase._tag !== "Moving"),
      );
      // Revoked while the record still moves: let go of, not kept to the stretch's end.
      expect(m.h.s.job?.phase._tag).toBe("Moving");
      expect(m.h.stretchRevoked).toContain(first);
    }),
  );
});

describe("an earlier attempt's stretch token", () => {
  it("is neither used by the next attempt nor kept for it", () => {
    const token = { token: "fake-move-1", expiresAt: 3_600_000 };
    const l = C.hold(C.EMPTY, 1, "move", token, 0);
    const second = { attempt: 2, phase: { _tag: "Moving" } } as unknown as R.Job;
    expect(C.heldOf(l, 2, "move")).toBeUndefined();
    expect(C.owed(C.ended(l, C.liveOf(second, 0), 0), 0)).toEqual(["fake-move-1"]);
    // Its own attempt in the stretch keeps it.
    const first = { attempt: 1, phase: { _tag: "Moving" } } as unknown as R.Job;
    expect(C.owed(C.ended(l, C.liveOf(first, 0), 0), 0)).toEqual([]);
  });
});

describe("a call the record no longer owes", () => {
  it.effect(
    "is not made, though its stretch's token is held: a later update numbered, or its deadline past",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const intent = { ref: "refs/heads/feat", expectedOld: PR.headSha, newSha: CREATED };
        for (const [what, deadline, updates] of [
          ["owed", now + R.MOVE_MS, 1],
          ["a later update numbered", now + R.MOVE_MS, 2],
          ["its deadline past", now - 1, 1],
        ] as const) {
          const h = harness();
          const moves: Array<string> = [];
          const ports: JR.Ports = {
            ...h.ports,
            github: {
              ...h.ports.github,
              updateBranch: (_i, token) =>
                Effect.sync(() => {
                  moves.push(token);
                  return JR.Did();
                }),
            },
          };
          const job = {
            request: requestOf("rebase"),
            digest: "d",
            attempt: 1,
            acceptedAt: now,
            phase: {
              _tag: "Moving",
              intent,
              deadline,
              awaiting: "updating",
              reads: 0,
              updates,
              unanswered: [],
            },
          } as unknown as R.Job;
          h.s.job = job;
          const held = { token: "fake-move-held", expiresAt: now + 3_600_000 };
          yield* h.storage.putCustody(C.hold(C.EMPTY, 1, "move", held, now));
          yield* Effect.exit(
            JR.world(ports, h.storage).run(
              { _tag: "UpdateBranch", attempt: 1, intent, update: 1 },
              job,
              commitOf(h.storage),
            ),
          );
          expect(moves, what).toEqual(what === "owed" ? ["fake-move-held"] : []);
          expect(h.stretchMinted, what).toEqual([]);
        }
      }),
  );
});

describe("a token owed", () => {
  it.effect(
    "is asked to be revoked across retries until an hour from when it was owed, then let go",
    () =>
      Effect.gen(function* () {
        const asked: Array<number> = [];
        const h = harness({
          mintStretch: (stretch, n) =>
            stretch === "pr"
              ? Effect.succeed(
                  JR.Did<JR.Minted>({ token: `fake-pr-${n}`, expiresAt: 0, refused: true }),
                )
              : undefined,
          revoke: (token) =>
            token === "fake-pr-1"
              ? Effect.map(Clock.currentTimeMillis, (now) => {
                  asked.push(now);
                  return JR.Unknown;
                })
              : undefined,
        });
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        yield* runner.start(requestOf("rebase"));
        yield* runner.settled;
        for (let i = 0; i < 180; i++) {
          yield* TestClock.adjust(R.TICK_MS);
          yield* runner.alarm;
          yield* runner.settled;
        }
        // Owed from its refusal at 0: asked again within the last retry of the hour's end, and never
        // past it.
        expect(asked.some((t) => t > C.TOKEN_LIFE_MS - 6 * 60_000)).toBe(true);
        expect(asked.every((t) => t < C.TOKEN_LIFE_MS)).toBe(true);
      }),
  );

  it("let go of, or ended with its stretch, already past its expiry, is owed all the same", () => {
    const token = { token: "fake-move-1", expiresAt: 100 };
    const held = C.hold(C.EMPTY, 1, "move", token, 0);
    const gone = C.liveOf(undefined, 200);
    expect(C.owed(C.ended(C.letGo(held, 1, "move", 200), gone, 200), 200)).toEqual(["fake-move-1"]);
    expect(C.owed(C.ended(held, gone, 200), 200)).toEqual(["fake-move-1"]);
  });
});

describe("a call while its stretch's token is minted", () => {
  it.effect("superseded, or past its deadline, before the mint answers, is not made", () =>
    Effect.gen(function* () {
      for (const change of ["superseded", "past its deadline"] as const) {
        const gate = yield* Deferred.make<void>();
        const asked = yield* Deferred.make<void>();
        const h = harness({
          mintStretch: (stretch, n) =>
            stretch === "move"
              ? Effect.andThen(
                  Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(gate)),
                  Effect.map(Clock.currentTimeMillis, (now) =>
                    JR.Did<JR.Minted>({ token: `fake-move-${n}`, expiresAt: now + 3_600_000 }),
                  ),
                )
              : undefined,
        });
        const moves: Array<string> = [];
        const ports: JR.Ports = {
          ...h.ports,
          github: {
            ...h.ports.github,
            updateBranch: (_i, token) =>
              Effect.sync(() => {
                moves.push(token);
                return JR.Did();
              }),
          },
        };
        const now = yield* Clock.currentTimeMillis;
        const intent = { ref: "refs/heads/feat", expectedOld: PR.headSha, newSha: CREATED };
        const phase = {
          _tag: "Moving",
          intent,
          deadline: now + 1_000,
          awaiting: "updating",
          reads: 0,
          updates: 1,
          unanswered: [],
        };
        const job = {
          request: requestOf("rebase"),
          digest: "d",
          attempt: 1,
          acceptedAt: now,
          phase,
        } as unknown as R.Job;
        h.s.job = job;
        const call = yield* Effect.forkChild(
          Effect.exit(
            JR.world(ports, h.storage).run(
              { _tag: "UpdateBranch", attempt: 1, intent, update: 1 },
              job,
              commitOf(h.storage),
            ),
          ),
        );
        yield* signalled(asked, call);
        if (change === "superseded")
          h.s.job = { ...job, phase: { ...phase, updates: 2 } } as unknown as R.Job;
        else yield* TestClock.adjust(2_000);
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(call);
        expect(moves, change).toEqual([]);
        const l = (yield* h.storage.custody) ?? C.EMPTY;
        expect(
          l.loose.map((t) => t.token),
          change,
        ).toEqual(["fake-move-1"]);
        expect(l.held ?? [], change).toEqual([]);
      }
    }),
  );

  it.effect("no longer owed, with nothing held, mints nothing", () =>
    Effect.gen(function* () {
      const h = harness();
      const now = yield* Clock.currentTimeMillis;
      const intent = { ref: "refs/heads/feat", expectedOld: PR.headSha, newSha: CREATED };
      const job = {
        request: requestOf("rebase"),
        digest: "d",
        attempt: 1,
        acceptedAt: now,
        phase: {
          _tag: "Moving",
          intent,
          deadline: now + R.MOVE_MS,
          awaiting: "updating",
          reads: 0,
          updates: 2,
          unanswered: [],
        },
      } as unknown as R.Job;
      h.s.job = job;
      yield* Effect.exit(
        JR.world(h.ports, h.storage).run(
          { _tag: "UpdateBranch", attempt: 1, intent, update: 1 },
          job,
          commitOf(h.storage),
        ),
      );
      expect(h.stretchMinted).toEqual([]);
    }),
  );
});

describe("a run's mint answered past its bound", () => {
  it.effect("is owed as custody keeps a token, from when it lands: refused, or already past", () =>
    Effect.gen(function* () {
      for (const answer of [
        { token: "fake-read-1", expiresAt: 3_600_000, refused: true as const },
        { token: "fake-read-1", expiresAt: 0 },
      ]) {
        const asked = yield* Deferred.make<void>();
        const h = harness({
          mint: (credential) =>
            credential === "read"
              ? Effect.andThen(
                  Deferred.succeed(asked, undefined),
                  Effect.as(Effect.sleep(JR.PORT_MS + 1), JR.Did<JR.Minted>(answer)),
                )
              : undefined,
          // Its revoke not answered: the entry stays as custody wrote it.
          revoke: (token) => (token === "fake-read-1" ? Effect.succeed(JR.Unknown) : undefined),
        });
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        const start = yield* Effect.forkChild(runner.start(requestOf("review")));
        // The mint asked: the start's digest, the platform's work, is past. The start gives up on
        // it at its bound; then it lands, and is written owed.
        yield* signalled(asked, start);
        yield* TestClock.adjust(JR.PORT_MS);
        yield* Fiber.join(start);
        yield* TestClock.adjust(1);
        const landed = yield* Clock.currentTimeMillis;
        yield* until(
          () =>
            Effect.runSync(h.storage.custody)?.loose.some((t) => t.token === "fake-read-1") ??
            false,
        );
        const l = (yield* h.storage.custody) ?? C.EMPTY;
        const owed = l.loose.filter((t) => t.token === "fake-read-1");
        expect(owed, JSON.stringify(answer)).toEqual([
          { token: "fake-read-1", expiresAt: Math.max(answer.expiresAt, landed + C.TOKEN_LIFE_MS) },
        ]);
        expect(h.started).toEqual([]);
      }
    }),
  );
});

describe("an earlier attempt's PR token, still held when the next attempt reads its PR", () => {
  it.effect("is not used by the next attempt, and is revoked", () =>
    Effect.gen(function* () {
      const h = harness();
      const now = yield* Clock.currentTimeMillis;
      // As an object left it: attempt 1 refused as GitHub did not answer, its revoke owed and
      // tried, to be tried again later, the object evicted before the ledger let the token go.
      h.s.last = 1;
      const old = { token: "fake-pr-old", expiresAt: now + C.TOKEN_LIFE_MS };
      yield* h.storage.putCustody({ ...C.hold(C.EMPTY, 1, "pr", old, now), owing: true });
      yield* h.storage.owe([{ _tag: "Revoke", attempt: 1 }], now);
      const [revoke] = yield* h.storage.owed;
      yield* h.storage.retry(revoke?.id ?? 0, now + 10 * 60_000);
      const reads: Array<string> = [];
      const runner = yield* JR.make(h.storage, h.alarm, {
        ...h.ports,
        github: {
          ...h.ports.github,
          readPr: (_request, token) =>
            Effect.sync(() => {
              reads.push(token);
              return JR.Did(PR);
            }),
        },
      });
      yield* runner.start(requestOf("rebase"));
      yield* runner.settled;
      expect(h.s.job?.attempt).toBe(2);
      // Read before attempt 1's revoke is tried again, with a token of its own.
      expect(h.revoked).not.toContain("fake-pr-old");
      expect(reads).toHaveLength(1);
      expect(reads[0]).not.toBe("fake-pr-old");
      for (let i = 0; i < 40 && !h.revoked.includes("fake-pr-old"); i++) {
        yield* TestClock.adjust(R.TICK_MS);
        yield* runner.alarm;
        yield* runner.settled;
      }
      expect(h.revoked).toContain("fake-pr-old");
    }),
  );

  it.effect(
    "is revoked before the next attempt's PR is read, when its retry falls due as the lease is taken",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const now = yield* Clock.currentTimeMillis;
        // As an object left it, its revoke due again 5 seconds on.
        h.s.last = 1;
        const old = { token: "fake-pr-old", expiresAt: now + C.TOKEN_LIFE_MS };
        yield* h.storage.putCustody({ ...C.hold(C.EMPTY, 1, "pr", old, now), owing: true });
        yield* h.storage.owe([{ _tag: "Revoke", attempt: 1 }], now);
        const [revoke] = yield* h.storage.owed;
        yield* h.storage.retry(revoke?.id ?? 0, now + 5_000);
        const atRead: Array<{ revoked: boolean; held: ReadonlyArray<string> }> = [];
        const runner = yield* JR.make(h.storage, h.alarm, {
          ...h.ports,
          // The lease taken as the revoke falls due: the next turn of the drain owes both.
          slots: { ...h.ports.slots, acquire: () => Effect.as(TestClock.adjust(5_000), JR.Did()) },
          github: {
            ...h.ports.github,
            readPr: () =>
              Effect.gen(function* () {
                const held = (yield* h.storage.custody)?.held ?? [];
                atRead.push({
                  revoked: h.revoked.includes("fake-pr-old"),
                  held: held.map((x) => `${x.attempt} ${x.stretch} ${x.token.token}`),
                });
                return JR.Did(PR);
              }),
          },
        });
        yield* runner.start(requestOf("rebase"));
        yield* runner.settled;
        expect(h.s.job?.attempt).toBe(2);
        expect(atRead).toEqual([{ revoked: true, held: ["2 pr fake-pr-1"] }]);
      }),
  );
});
