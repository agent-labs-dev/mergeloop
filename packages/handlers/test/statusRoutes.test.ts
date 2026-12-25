// `pull_status` and `list_events` through the app: `pull_status` and `events` of
// `crates/web/src/api.rs`, and the Rust's tests of them in `crates/web/src/lib.rs` by name. The
// read behind them is `PullStatus` (`pullStatus.test.ts`).
import { describe, expect, it } from "@effect/vitest";
import { Lane, RepoName, Spend } from "@mergeloop/core";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T0 } from "../../auth/test/support.ts";
import { laneView } from "../src/laneViews.ts";
import type { QueueEvent, QueueRead } from "../src/pullStatus.ts";
import { EVENTS_LIMIT } from "../src/queue.ts";
import { STATUS_EVENTS } from "../src/repos.ts";
import { eventRow, known, project, REPOS } from "./seed.ts";
import { type AppOptions, app, github, req, session } from "./support.ts";

const ID = REPOS.readable.repoId;
const COOKIE = { cookie: "mp_session=tok" };
const get = (path: string, headers: Record<string, string> = COOKIE) =>
  req("GET", path, { headers });

/** A lane where #4 runs. */
const read: QueueRead = {
  lanes: [
    Effect.runSync(
      laneView(
        "o/r",
        "main",
        {
          ...Lane.emptyLane,
          entries: [
            {
              ...Schema.decodeUnknownSync(Lane.Entry)({
                number: 4,
                priority: false,
                state: "Waiting",
              }),
              state: { kind: "active" },
            },
          ],
        },
        { kinds: () => Effect.succeed([]), review: () => Option.none() },
      ),
    ),
  ],
  exits: [],
};

/** An agent's run, as the queue writes its event. */
const run: Spend.Spend = {
  task: "rebase",
  done: true,
  files: "a.rs",
  turns: 12,
  costUsd: Option.some(0.5),
  model: Option.some("claude-x"),
  effort: Option.some("high"),
};
const EVENTS: ReadonlyArray<QueueEvent> = [
  { pr: 4, at: "2026-12-08T11:59:00.000Z", kind: Spend.kind(run), message: Spend.message(run) },
  { pr: 4, at: "2026-12-08T11:58:00.000Z", kind: "enqueued", message: "" },
];

/** The world, its repo `o/r` known, the object's reads as `read` and `EVENTS` say. */
const world = (asked: Array<[Option.Option<number>, number]> = [], options: AppOptions = {}) =>
  app({
    queueRead: () => read,
    queueEvents: (_id, pr, limit) => {
      asked.push([pr, limit]);
      return EVENTS;
    },
    ...options,
  });

describe("crates/web/src/api.rs pull_status", () => {
  it.effect("is the PR's state as /api/v1 says it, and its latest events, newest first", () => {
    const asked: Array<[Option.Option<number>, number]> = [];
    const a = world(asked);
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, ID, "o/r");
        const res = yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"));
        expect(res.status).toBe(200);
        const view = JSON.parse(res.text) as Record<string, unknown>;
        // The state's fields, flattened as the Rust's, then the events.
        expect(Object.keys(view)).toEqual([
          "repo",
          "number",
          "url",
          "mergeloop",
          "queue",
          "merged",
          "ejected",
          "events",
        ]);
        expect(view.queue).toMatchObject({ state: "running", position: 1 });
        expect(view.events).toEqual([
          {
            repo: "o/r",
            pr: 4,
            at: "2026-12-08T11:59:00.000Z",
            kind: Spend.kind(run),
            message: Spend.message(run),
            spend: {
              task: "rebase",
              done: true,
              files: "a.rs",
              turns: 12,
              cost_usd: 0.5,
              model: "claude-x",
              effort: "high",
            },
          },
          {
            repo: "o/r",
            pr: 4,
            at: "2026-12-08T11:58:00.000Z",
            kind: "enqueued",
            message: "",
            spend: null,
          },
        ]);
        // The PR's own, as many as the Rust's status has.
        expect(asked).toEqual([[Option.some(4), STATUS_EVENTS]]);
        expect(STATUS_EVENTS).toBe(10);
      }),
    );
  });

  it.effect(
    "a PR number past 32 bits is refused (differs from the Rust on purpose, whose view cut it)",
    () => {
      const a = world();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          const res = yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4294967296/status"));
          expect([res.status, res.text]).toEqual([400, "The PR number must be a PR's."]);
        }),
      );
    },
  );

  it.effect(
    "fails, never answers a status without its events, when the repo's object is down",
    () => {
      const a = world([], { lanesDown: [ID] });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, ID, "o/r");
          const res = yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"));
          expect([res.status, res.text]).toEqual([500, "internal error"]);
        }),
      );
    },
  );
  it.effect("fails, never answers a status without its events, when only the events fail", () => {
    const a = world([], { eventsDown: [ID] });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, ID, "o/r");
        const res = yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"));
        expect([res.status, res.text]).toEqual([500, "internal error"]);
        // The lanes were read: it is the events that failed the status.
        expect(a.lanes).toEqual([ID, ID]);
      }),
    );
  });

  it.effect(
    "cold, a user's status and events read no repo of GitHub (the listing names it); a token's, once",
    () => {
      const repoReads: Array<string> = [];
      const a = world([], {
        github: (call) => {
          if (call.path === "/repos/o/r") repoReads.push(call.token);
          return github(call);
        },
      });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, ID, "o/r");
          const user = yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"));
          expect([user.status, repoReads]).toEqual([200, []]);
          const events = yield* a.fetch(get("/api/w/1/events?repo=o/r"));
          expect([events.status, repoReads]).toEqual([200, []]);
          const token = yield* a.fetch(
            get("/api/w/1/repos/o/r/pulls/4/status", { authorization: "Bearer ghp_y" }),
          );
          expect([token.status, repoReads]).toEqual([200, ["ghp_y"]]);
        }),
      );
    },
  );

  it.effect("answers a token under the name asked, of a repo GitHub names otherwise now", () => {
    const a = world([], {
      github: (call) =>
        call.path === "/repos/o/old"
          ? [200, "", JSON.stringify({ id: ID, full_name: "o/new", private: false })]
          : call.path === "/repos/o/new/installation"
            ? [200, "", JSON.stringify({ id: 1 })]
            : github(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, ID, "o/r");
        const res = yield* a.fetch(
          get("/api/w/1/repos/o/old/pulls/4/status", { authorization: "Bearer ghp_y" }),
        );
        expect(res.status).toBe(200);
        const view = JSON.parse(res.text) as { repo: string; events: Array<{ repo: string }> };
        expect([view.repo, ...view.events.map((e) => e.repo)]).toEqual(["o/old", "o/old", "o/old"]);
      }),
    );
  });

  it.effect(
    "reads the repo its rule judged: a user's from the listing, never GitHub's read of the name",
    () => {
      // The listing names 501 at `o/r`; GitHub's read of the name would say 1501.
      const a = world([], {
        github: (call) =>
          call.path === "/repos/o/r"
            ? [200, "", JSON.stringify({ id: 1501, full_name: "o/r", private: false })]
            : github(call),
      });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, ID, "o/r");
          expect((yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"))).status).toBe(200);
          expect((yield* a.fetch(get("/api/w/1/events?repo=o/r"))).status).toBe(200);
          expect(a.lanes).toEqual([ID, ID, ID]);
        }),
      );
    },
  );
});

describe("crates/web/src/api.rs events", () => {
  it.effect("is the repo's events, newest first, up to 200, of the PR asked or of all", () => {
    const asked: Array<[Option.Option<number>, number]> = [];
    const a = world(asked);
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, ID, "o/r");
        const all = yield* a.fetch(get("/api/w/1/events?repo=o/r"));
        expect(all.status).toBe(200);
        expect((JSON.parse(all.text) as Array<{ kind: string }>).map((e) => e.kind)).toEqual([
          Spend.kind(run),
          "enqueued",
        ]);
        yield* a.fetch(get("/api/w/1/events?repo=o/r&pr=4"));
        expect(asked).toEqual([
          [Option.none(), EVENTS_LIMIT],
          [Option.some(4), EVENTS_LIMIT],
        ]);
        expect(EVENTS_LIMIT).toBe(200);
        // Under the name asked, as the status answers.
        const upper = yield* a.fetch(get("/api/w/1/events?repo=O/R"));
        expect((JSON.parse(upper.text) as Array<{ repo: string }>)[0]?.repo).toBe("O/R");
      }),
    );
  });

  it.effect(
    "of a repo the workspace has no row of, or a PR past what a number holds, is none",
    () => {
      const asked: Array<[Option.Option<number>, number]> = [];
      const a = world(asked);
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          expect((yield* a.fetch(get("/api/w/1/events?repo=o/r"))).text).toBe("[]");
          yield* known(1, ID, "o/r");
          const big = yield* a.fetch(get("/api/w/1/events?repo=o/r&pr=18446744073709551615"));
          expect([big.status, big.text]).toEqual([200, "[]"]);
          expect(asked).toEqual([]);
        }),
      );
    },
  );
});

describe("crates/web/src/lib.rs", () => {
  it.effect("a_user_reaches_only_the_repos_they_can_read (its events and status halves)", () => {
    const a = world();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* known(1, ID, "o/r");
        yield* known(1, REPOS.unread.repoId, REPOS.unread.name);
        const status = (path: string) => Effect.map(a.fetch(get(path)), (r) => r.status);
        for (const [path, ofA] of [
          ["/api/w/1/events?repo=o/secret", "/api/w/1/events?repo=o/r"],
          // GitHub's repo names ignore case.
          ["/api/w/1/events?repo=O/Secret", "/api/w/1/events?repo=O/R"],
          ["/api/w/1/repos/o/secret/pulls/2/status", "/api/w/1/repos/o/r/pulls/1/status"],
        ] as const) {
          expect([path, yield* status(path)]).toEqual([path, 404]);
          expect([ofA, yield* status(ofA)]).toEqual([ofA, 200]);
        }
      }),
    );
  });
});

/**
 * GitHub as the world's, but `o/r` is repo 1501 now, to the user's listing and to a token: another
 * repo than our rows keep there.
 */
const reused = (call: Parameters<typeof github>[0]): ReturnType<typeof github> =>
  call.path.startsWith("/user/installations/1/repositories")
    ? [
        200,
        "",
        JSON.stringify({
          total_count: 1,
          repositories: [{ id: 1501, full_name: "o/r", private: false }],
        }),
      ]
    : call.path === "/repos/o/r"
      ? [200, "", JSON.stringify({ id: 1501, full_name: "o/r", private: false })]
      : github(call);

describe("the repo pull_status and list_events are about", () => {
  it.effect(
    "is the one GitHub names by id: another repo our rows keep at the name tells nothing (differs from the Rust on purpose)",
    () => {
      const asked: Array<[Option.Option<number>, number]> = [];
      const a = world(asked, { github: reused });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* known(1, ID, "o/r");
          const status = JSON.parse(
            (yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"))).text,
          ) as { mergeloop: { state: string }; queue: unknown; events: unknown };
          expect([status.mergeloop.state, status.queue, status.events]).toEqual(["off", null, []]);
          expect((yield* a.fetch(get("/api/w/1/events?repo=o/r"))).text).toBe("[]");
          // The first repo's object is never asked.
          expect([a.lanes, asked]).toEqual([[], []]);
        }),
      );
    },
  );

  it.effect("of a repo our rows do not hold is nothing, though D1 keeps events of its id", () => {
    const asked: Array<[Option.Option<number>, number]> = [];
    const a = world(asked);
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        // D1 holds an event under the repo's id, and then the repo is forgotten.
        yield* known(1, ID, "o/r");
        yield* project([eventRow({ installationId: 1, repoId: ID }, 1, 4, "enqueued", "", T0)]);
        yield* (yield* Workspaces).forget(1, ID, T0);
        expect((yield* a.fetch(get("/api/w/1/events?repo=o/r&pr=4"))).text).toBe("[]");
        const status = JSON.parse(
          (yield* a.fetch(get("/api/w/1/repos/o/r/pulls/4/status"))).text,
        ) as { mergeloop: { state: string }; events: unknown };
        expect([status.mergeloop.state, status.events]).toEqual(["off", []]);
        expect([a.lanes, asked]).toEqual([[], []]);
      }),
    );
  });

  it.effect("of a repo whose queue does not run reads D1's events, and asks no object", () => {
    const asked: Array<[Option.Option<number>, number]> = [];
    const a = world(asked);
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* (yield* Workspaces).setHasConfig(
          1,
          { repoId: ID, name: Option.getOrThrow(RepoName.parse("o/r")) },
          false,
          0,
        );
        yield* project([eventRow({ installationId: 1, repoId: ID }, 1, 4, "enqueued", "", T0)]);
        const res = yield* a.fetch(get("/api/w/1/events?repo=o/r&pr=4"));
        expect((JSON.parse(res.text) as Array<{ kind: string }>).map((e) => e.kind)).toEqual([
          "enqueued",
        ]);
        expect([a.lanes, asked]).toEqual([[], []]);
      }),
    );
  });
});
