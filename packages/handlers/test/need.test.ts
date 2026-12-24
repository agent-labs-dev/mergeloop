// `next_need` through the app (`crates/web/src/need.rs` `next_need` and `read`): the need of a PR
// read by the id its rule judged, the wait for a newer one, and an ejection told against the head.

import { describe, expect, it } from "@effect/vitest";
import { Lane, RepoName } from "@mergeloop/core";
import { Workspaces } from "@mergeloop/workspace";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { TestClock } from "effect/testing";
import { Limiter, POLICIES } from "../src/Limiter.ts";
import { laneView } from "../src/laneViews.ts";
import { EVENTS_READ, MAX_HELD, MAX_WAIT, type NeedRead, POLL_MS } from "../src/need.ts";
import { ANSWERING } from "../src/needDecide.ts";
import { FakeGitHub } from "./fakeGitHub.ts";
import { headersOf } from "./routes.ts";
import { known } from "./seed.ts";
import { type AppOptions, app, github, req, T0 } from "./support.ts";
import { seed } from "./walk.ts";

const NEXT = "/api/w/1/repos/o/r/pulls/7/next";
type View = {
  needs: string;
  id: string;
  brief: string;
  then: string;
  exit_code: number;
  layer: number | null;
};

const world = (o: AppOptions = {}) =>
  app({
    repo: new FakeGitHub({
      pulls: [
        {
          number: 7,
          head: "b",
          base: "main",
          title: "t",
          body: "",
          user: { login: "ada", type: "User" },
        },
      ],
    }),
    github: (call) =>
      call.path === "/repos/o/r/git/ref/pull/7/head"
        ? [200, "", JSON.stringify({ object: { sha: "h2" } })]
        : github(call),
    ...o,
  });

/** The world's clock, which its requests sleep on. */
const testClock = Effect.withFiber((f) =>
  Effect.succeed(f.getRef(Clock.Clock) as TestClock.TestClock),
);

/**
 * Moves the world's clock on by `ms`, a second at a time. Before each second every call of `held`
 * has answered or sleeps on the clock, so its reads fall on the seconds a test names, however long
 * its work between them takes.
 */
const pass = (ms: number, held: ReadonlyArray<Fiber.Fiber<unknown, unknown>>) =>
  Effect.gen(function* () {
    const clock = yield* testClock;
    const asleep = Effect.promise(async () => {
      const waiting = () => held.filter((f) => f.pollUnsafe() === undefined).length;
      while (clock.stateUnsafe().sleeps.length < waiting()) {
        await new Promise((r) => setTimeout(r, 1));
      }
    });
    for (let t = 0; t < ms; t += 1000) {
      yield* asleep;
      yield* clock.adjust(1000);
    }
    yield* asleep;
  });

const next = (a: ReturnType<typeof world>, query = "") =>
  Effect.map(a.fetch(req("GET", `${NEXT}${query}`, { headers: headersOf("user") })), (r) => {
    expect(r.status).toBe(200);
    return JSON.parse(r.text) as View;
  });

describe("crates/web/src/need.rs next_need", () => {
  it.effect(
    "a PR not queued needs queueing, read of the repo's object by the id the rule judged",
    () => {
      const asked: Array<string> = [];
      const a = world({
        needRead: (repoId, pr, eventsOf) => {
          asked.push(`${repoId} #${pr} of #${eventsOf}`);
          return { exit: null, events: [], enqueued: null };
        },
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const v = yield* next(a);
          expect([v.needs, v.exit_code, v.then]).toEqual([
            "queue",
            0,
            `mergeloop o/r#7 --after ${v.id}`,
          ]);
          expect(asked).toEqual([`501 #7 of #7`]);
        }),
      );
    },
  );

  it.effect("a need the agent saw holds the call for its wait, then answers `wait`", () => {
    const reads: Array<number> = [];
    const a = world({
      needRead: () => {
        reads.push(1);
        return { exit: null, events: [], enqueued: null };
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const first = yield* next(a);
        const fiber = yield* Effect.forkChild(next(a, `?after=${first.id}&wait=7`));
        yield* pass(POLL_MS * 3, [fiber]);
        const v = yield* Fiber.join(fiber);
        expect([v.needs, v.id, v.exit_code]).toEqual(["wait", first.id, 0]);
        expect(v.brief).toBe(`Nothing new since \`${first.id}\`. Run \`${v.then}\` again.`);
        // The first call, then the held one: read at 0, 3 and 6 seconds.
        expect(reads.length).toBe(4);
      }),
    );
  });

  it.effect(
    `a wait past ${MAX_WAIT} seconds holds ${MAX_WAIT}, reading every ${POLL_MS / 1000}`,
    () => {
      let reads = 0;
      const a = world({
        needRead: () => {
          reads++;
          return { exit: null, events: [], enqueued: null };
        },
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const first = yield* next(a);
          reads = 0;
          const fiber = yield* Effect.forkChild(next(a, `?after=${first.id}&wait=3600`));
          yield* pass(60_000, [fiber]);
          expect((yield* Fiber.join(fiber)).needs).toBe("wait");
          // Reads at 0, 3, … 48 seconds: the next would end past 50.
          expect(reads).toBe(17);
        }),
      );
    },
  );

  it.effect(
    "an ejection of an older head reads the head once a request, and needs queueing",
    () => {
      let heads = 0;
      const ejected: Omit<NeedRead, "read"> = {
        exit: {
          id: 4,
          outcome: "ejected",
          detail: "checks failed",
          head: "h1",
          at: "2026-11-04T10:00:00.000Z",
        },
        events: [],
        enqueued: null,
      };
      const a = world({
        needRead: () => ejected,
        github: (call) => {
          if (call.path === "/repos/o/r/git/ref/pull/7/head") {
            heads++;
            return [200, "", JSON.stringify({ object: { sha: "h2" } })];
          }
          return github(call);
        },
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          // The agent pushed its fix after the queue judged h1: it queues the PR again.
          const v = yield* next(a);
          expect([v.needs, heads]).toEqual(["queue", 1]);
          // Held on that need for its wait, the request reads the head once, not at each read.
          const fiber = yield* Effect.forkChild(next(a, `?after=${v.id}&wait=7`));
          yield* pass(POLL_MS * 3, [fiber]);
          expect((yield* Fiber.join(fiber)).needs).toBe("wait");
          expect(heads).toBe(2);
        }),
      );
    },
  );

  it.effect("a repo whose queue does not run answers at once, from D1, no object asked", () => {
    const a = world();
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* (yield* Workspaces).setHasConfig(
          1,
          { repoId: 501, name: Option.getOrThrow(RepoName.parse("o/r")) },
          false,
          0,
        );
        const first = yield* next(a);
        expect([first.needs, first.exit_code]).toEqual(["off", 12]);
        // Settled: answered at once, though the agent saw it and would wait.
        const again = yield* next(a, `?after=${first.id}&wait=50`);
        expect([again.needs, again.id]).toEqual(["off", first.id]);
        expect(a.lanes).toEqual([]);
      }),
    );
  });

  it.effect(`the events read are the newest ${EVENTS_READ} of the layer that holds the PR`, () =>
    Effect.sync(() => expect(EVENTS_READ).toBe(50)),
  );
});

/** `o/r`'s lane, with #7 in a stack with #9, held on #9 for `reason`. */
const heldOn9 = (reason: "unresolved_threads" | "review_changes" = "unresolved_threads") => {
  const base = Effect.runSync(
    laneView(
      "o/r",
      "main",
      {
        ...Lane.emptyLane,
        entries: [
          Schema.decodeUnknownSync(Lane.Entry)({ number: 7, priority: false, state: "Waiting" }),
        ],
      },
      { kinds: () => Effect.succeed([]), review: () => Option.none() },
    ),
  );
  const entry = base.entries[0];
  if (entry === undefined) throw new Error("no entry");
  return {
    lanes: [
      {
        ...base,
        entries: [
          {
            ...entry,
            state: "held" as const,
            stack_id: 3,
            layers: [7, 9],
            hold: { reason, layer: 9, message: "threads hold #9" },
          },
        ],
      },
    ],
    exits: [],
  };
};

/** A plain fetch of the need, its status and text as they came. */
const raw = (a: ReturnType<typeof world>, query = "") =>
  a.fetch(req("GET", `${NEXT}${query}`, { headers: headersOf("user") }));

describe("what next_need reads, and of whom", () => {
  it.effect("a stack layer's events when that layer holds the PR", () => {
    const asked: Array<number> = [];
    const a = world({
      queueRead: () => heldOn9(),
      needRead: (_repoId, _pr, eventsOf) => {
        asked.push(eventsOf);
        return { exit: null, events: [], enqueued: null };
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const v = yield* next(a);
        expect([v.needs, asked]).toEqual(["threads", [9]]);
        expect(v.brief).toContain("on #9, a layer of its stack");
      }),
    );
  });

  it.effect("the layer that holds it whose review's post is owed: it waits for the post", () => {
    const a = world({ queueRead: () => ({ ...heldOn9("review_changes"), posting: [9] }) });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const v = yield* next(a);
        expect([v.needs, v.layer]).toEqual(["wait", 9]);
        expect(v.brief).toContain("MergeLoop is posting its review on GitHub");
      }),
    );
  });

  it.effect(
    "the layer that holds it whose review's agent answers a question: it waits for it",
    () => {
      const a = world({ queueRead: () => ({ ...heldOn9("review_changes"), answering: [9] }) });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const v = yield* next(a);
          expect([v.needs, v.layer]).toEqual(["wait", 9]);
          expect(v.brief).toContain(ANSWERING);
        }),
      );
    },
  );

  it.effect("for_daemon tells the daemon's agent what to change, files only", () => {
    const a = world({ queueRead: () => heldOn9("review_changes") });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const daemon = yield* next(a, "?for_daemon=true");
        expect(daemon.brief).toContain("do not commit, push, reply or resolve");
        const agent = yield* next(a);
        expect(agent.brief).not.toContain("do not commit, push, reply or resolve");
      }),
    );
  });

  it.effect("a merged PR is settled: answered at once, never held, though the agent saw it", () => {
    let reads = 0;
    const merged: Omit<NeedRead, "read"> = {
      exit: { id: 8, outcome: "merged", detail: "abc", head: null, at: "2026-11-04T10:00:00.000Z" },
      events: [],
      enqueued: null,
    };
    const a = world({
      needRead: () => {
        reads++;
        return merged;
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const first = yield* next(a);
        expect(first.needs).toBe("merged");
        const again = yield* next(a, `?after=${first.id}&wait=${MAX_WAIT}`);
        expect([again.needs, again.id, reads]).toEqual(["merged", first.id, 2]);
      }),
    );
  });

  it.effect("a repo we hold no row of needs `off`: no object asked, no head read", () => {
    const a = world();
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        yield* (yield* Workspaces).forget(1, 501, T0);
        const v = yield* next(a);
        expect([v.needs, v.exit_code]).toEqual(["off", 12]);
        expect(a.lanes).toEqual([]);
        expect(a.repo.calls.some((c) => c.path.includes("/git/ref/pull/"))).toBe(false);
      }),
    );
  });

  it.effect(
    "a PR of a repo off, enqueued after its last exit, needs `off`, not joining (differs from the Rust on purpose)",
    () => {
      const joining: Omit<NeedRead, "read"> = {
        exit: {
          id: 4,
          outcome: "ejected",
          detail: "x",
          head: "h1",
          at: "2026-11-04T10:00:00.000Z",
        },
        events: [],
        enqueued: "2026-11-04T10:05:00.000Z",
      };
      const a = world({ needRead: () => joining });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* (yield* Workspaces).setHasConfig(
            1,
            { repoId: 501, name: Option.getOrThrow(RepoName.parse("o/r")) },
            false,
            0,
          );
          const v = yield* next(a);
          expect(v.needs).toBe("off");
          expect(a.lanes).toEqual([]);
        }),
      );
    },
  );
});

describe("an unknown is never read as a state", () => {
  const ejected: Omit<NeedRead, "read"> = {
    exit: { id: 4, outcome: "ejected", detail: "x", head: "h1", at: "2026-11-04T10:00:00.000Z" },
    events: [],
    enqueued: null,
  };

  it.effect("a head GitHub limits is a failure the agent asks again, not no head", () => {
    const a = world({
      needRead: () => ejected,
      github: (call) =>
        call.path === "/repos/o/r/git/ref/pull/7/head"
          ? [
              403,
              "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 1\r\n",
              '{"message":"API rate limit exceeded"}',
            ]
          : github(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* raw(a);
        expect(res.status).toBe(503);
      }),
    );
  });

  it.effect("a head GitHub cannot serve is a failure the agent asks again, not no head", () => {
    const a = world({
      needRead: () => ejected,
      github: (call) =>
        call.path === "/repos/o/r/git/ref/pull/7/head" ? [503, "", "{}"] : github(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* Effect.forkChild(raw(a));
        yield* pass(60_000, [res]);
        expect((yield* Fiber.join(res)).status).toBeGreaterThanOrEqual(500);
      }),
    );
  });

  it.effect("with no GitHub App to read the head, the call is 409, as the Rust's", () => {
    const a = world({ needRead: () => ejected, hostedApp: false });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* raw(a);
        expect([res.status, res.text]).toEqual([409, "No GitHub App yet."]);
      }),
    );
  });

  it.effect("a head GitHub cannot find is none, as the Rust's: the ejection is the need", () => {
    const a = world({
      needRead: () => ejected,
      github: (call) =>
        call.path === "/repos/o/r/git/ref/pull/7/head" ? [404, "", "{}"] : github(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        expect((yield* next(a)).needs).toBe("ejected");
      }),
    );
  });
});

describe("what a held call costs", () => {
  it.effect("one of the caller's `v1` allowance a call, however long it holds", () => {
    const a = world({
      limiter: Limiter.memory({ ...POLICIES, v1: { limit: 1, periodSecs: 60 } }),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        expect((yield* raw(a)).status).toBe(200);
        const second = yield* raw(a);
        expect(second.status).toBe(429);
      }),
    );
  });

  it.effect(
    `one caller holds at most ${MAX_HELD} calls: the one past it is answered at once`,
    () => {
      let reads = 0;
      const a = world({
        needRead: () => {
          reads++;
          return { exit: null, events: [], enqueued: null };
        },
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const first = yield* next(a);
          const holding = yield* Effect.forEach(Array.from({ length: MAX_HELD }), () =>
            Effect.forkChild(next(a, `?after=${first.id}&wait=${MAX_WAIT}`)),
          );
          yield* pass(1000, holding);
          // The cap is reached: this one holds nothing, and answers `wait` at once.
          const past = yield* next(a, `?after=${first.id}&wait=${MAX_WAIT}`);
          expect([past.needs, past.id]).toEqual(["wait", first.id]);
          yield* pass(MAX_WAIT * 1000, holding);
          for (const f of holding) expect((yield* Fiber.join(f)).needs).toBe("wait");
          // Those ended, the caller holds a call again: read at 0, 3 and 6 seconds.
          reads = 0;
          const again = yield* Effect.forkChild(next(a, `?after=${first.id}&wait=7`));
          yield* pass(POLL_MS * 3, [again]);
          expect([(yield* Fiber.join(again)).needs, reads]).toEqual(["wait", 3]);
        }),
      );
    },
  );
});
