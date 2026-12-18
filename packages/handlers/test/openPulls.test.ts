// `list_open_pulls` through the app: `open_pulls` of `crates/web/src/api.rs`, and the Rust's test of
// it by name in `crates/web/src/lib.rs`.
import { describe, expect, it } from "@effect/vitest";
import { Lane, RepoName } from "@mergeloop/core";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { laneView } from "../src/laneViews.ts";
import type { QueueRead } from "../src/pullStatus.ts";
import { FakeGitHub } from "./fakeGitHub.ts";
import { headersOf } from "./routes.ts";
import { known } from "./seed.ts";
import { app, type Call, github, req } from "./support.ts";
import { seed } from "./walk.ts";

const person = (login: string) => ({ login, type: "User" }) as const;
const pull = (number: number, draft: boolean, author: string) => ({
  number,
  head: `b${number}`,
  base: "main",
  title: `PR ${number}`,
  body: "",
  user: person(author),
  draft,
});

/** `o/r`'s lane, #8 waiting in it. */
const read: QueueRead = {
  lanes: [
    Effect.runSync(
      laneView(
        "o/r",
        "main",
        {
          ...Lane.emptyLane,
          entries: [
            Schema.decodeUnknownSync(Lane.Entry)({ number: 8, priority: false, state: "Waiting" }),
          ],
        },
        { kinds: () => Effect.succeed([]), review: () => Option.none() },
      ),
    ),
  ],
  exits: [],
};

/** The repos GitHub lists to the user in installation 1, by id. */
const listing =
  (repos: ReadonlyArray<readonly [number, string]>) =>
  (call: Parameters<typeof github>[0]): ReturnType<typeof github> =>
    call.path.startsWith("/user/installations/1/repositories")
      ? [
          200,
          "",
          JSON.stringify({
            total_count: repos.length,
            repositories: repos.map(([id, full_name]) => ({ id, full_name, private: false })),
          }),
        ]
      : github(call);

/** The repos whose open PRs GitHub was asked for, by name. */
const askedOf = (calls: ReadonlyArray<Call>) =>
  calls
    .filter((c) => c.path === "/graphql" && c.body.includes("pullRequests(states: OPEN"))
    .map((c) => (JSON.parse(c.body) as { variables: { name: string } }).variables.name);

const get = (path: string) => req("GET", path, { headers: headersOf("user") });

describe("crates/web/src/lib.rs", () => {
  it.effect("open_pulls_list_drafts_and_queued_prs_with_their_queue_state", () => {
    const repo = new FakeGitHub({ pulls: [pull(7, true, "ada"), pull(8, false, "bob")] });
    const a = app({
      repo,
      github: listing([
        [501, "o/r"],
        [601, "o/y"],
      ]),
      queueRead: (repoId) => (repoId === 501 ? read : { lanes: [], exits: [] }),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        // `o/r` queues; `o/y` the user reads too, but its queue does not run.
        yield* known(1, 501, "o/r");
        yield* (yield* Workspaces).setHasConfig(
          1,
          { repoId: 601, name: Option.getOrThrow(RepoName.parse("o/y")) },
          false,
          0,
        );
        const res = yield* a.fetch(get("/api/w/1/pulls"));
        expect(res.status).toBe(200);
        const pulls = JSON.parse(res.text) as Array<Record<string, unknown>>;
        expect(pulls.length).toBe(2);
        expect(askedOf(repo.calls)).toEqual(["r"]);
        const [draft, queued] = pulls;
        expect([draft?.number, draft?.draft, draft?.queue]).toEqual([7, true, null]);
        expect(queued?.number).toBe(8);
        expect(queued?.queue).toMatchObject({ state: "waiting" });
        expect(queued?.url).toBe("https://github.com/o/r/pull/8");
        const byAda = JSON.parse((yield* a.fetch(get("/api/w/1/pulls?author=ADA"))).text) as Array<{
          number: number;
        }>;
        expect(byAda.map((p) => p.number)).toEqual([7]);
      }),
    );
  });
});

describe("the repos list_open_pulls reads (differs from the Rust on purpose, which reads by name)", () => {
  it.effect("are GitHub's by id: our row of another repo at the listed name shows nothing", () => {
    const repo = new FakeGitHub({ pulls: [pull(7, false, "ada")] });
    // GitHub lists `o/r` as repo 1501; our row of 501 is still named `o/r`, its queue on.
    const a = app({ repo, github: listing([[1501, "o/r"]]) });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(get("/api/w/1/pulls"));
        expect([res.status, res.text]).toEqual([200, "[]"]);
        expect(askedOf(repo.calls)).toEqual([]);
        expect(a.lanes).toEqual([]);
      }),
    );
  });

  it.effect("one asked is read whether its queue runs or not, by the id its rule judged", () => {
    const repo = new FakeGitHub({ pulls: [pull(7, false, "ada")] });
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* (yield* Workspaces).setHasConfig(
          1,
          { repoId: 501, name: Option.getOrThrow(RepoName.parse("o/r")) },
          false,
          0,
        );
        const res = yield* a.fetch(get("/api/w/1/pulls?repo=o/r"));
        const pulls = JSON.parse(res.text) as Array<{ number: number; queue: unknown }>;
        expect([res.status, pulls.map((p) => [p.number, p.queue])]).toEqual([200, [[7, null]]]);
        // Its queue does not run: no object asked.
        expect(a.lanes).toEqual([]);
        expect((yield* a.fetch(get("/api/w/1/pulls?repo=nope"))).status).toBe(400);
      }),
    );
  });
});

describe("the repos list_open_pulls reads, each joined by id", () => {
  const twoRepos = () => {
    // GitHub lists `o/r` and `o/Zed` to the user; its open-PRs query answers each by its id.
    const repo = new FakeGitHub({
      pulls: [{ ...pull(7, false, "ada"), labels: ["mergeloop", "bug"] }],
      ids: { Zed: 601 },
    });
    const a = app({
      repo,
      github: listing([
        [501, "o/r"],
        [601, "o/Zed"],
      ]),
    });
    return { repo, a };
  };

  it.effect(
    "two running repos, in the Rust's order (case and all), each PR with its labels",
    () => {
      const { repo, a } = twoRepos();
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          yield* known(1, 601, "o/Zed");
          const pulls = JSON.parse((yield* a.fetch(get("/api/w/1/pulls"))).text) as Array<{
            repo: string;
            labels: Array<string>;
          }>;
          // `o/Zed` sorts before `o/r` by its bytes, as the Rust sorts: a case-blind sort would not.
          expect(askedOf(repo.calls)).toEqual(["Zed", "r"]);
          expect(pulls.map((p) => [p.repo, p.labels])).toEqual([
            ["o/Zed", ["mergeloop", "bug"]],
            ["o/r", ["mergeloop", "bug"]],
          ]);
        }),
      );
    },
  );

  it.effect(
    "a repo GitHub answers under another id than the one judged is left out (differs from the Rust on purpose)",
    () => {
      // `o/Zed` is listed as 601, but GitHub's query now answers 777 under its name.
      const repo = new FakeGitHub({ pulls: [pull(7, false, "ada")], ids: { Zed: 777 } });
      const a = app({
        repo,
        github: listing([
          [501, "o/r"],
          [601, "o/Zed"],
        ]),
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          yield* known(1, 601, "o/Zed");
          const pulls = JSON.parse((yield* a.fetch(get("/api/w/1/pulls"))).text) as Array<{
            repo: string;
          }>;
          expect(pulls.map((p) => p.repo)).toEqual(["o/r"]);
          expect(a.lanes).not.toContain(601);
        }),
      );
    },
  );

  it.effect("a repo with no open PR asks nothing of its object", () => {
    const repo = new FakeGitHub({ pulls: [] });
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        expect((yield* a.fetch(get("/api/w/1/pulls"))).text).toBe("[]");
        expect(a.lanes).toEqual([]);
      }),
    );
  });

  it.effect("a read GitHub forbids (SSO) says so, not a want of triage access", () => {
    const repo = new FakeGitHub({ pulls: [pull(7, false, "ada")] });
    repo.fault = (c) =>
      c.path === "/graphql" && c.body.includes("pullRequests(states: OPEN")
        ? [403, "", '{"message":"Resource protected by organization SAML enforcement"}']
        : undefined;
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(get("/api/w/1/pulls"));
        expect([res.status, res.text]).toEqual([
          403,
          "GitHub would not list o/r's open PRs to you: if its organization wants SSO, authorize your token for it.",
        ]);
      }),
    );
  });
});
