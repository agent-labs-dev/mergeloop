// The repo each read is about: the one GitHub names to the caller, by id, never another repo our
// rows keep under the same name. `lanes`, the history and its statistics, review statistics, and
// the settings routes that ask whether the repo's queue runs. The Rust reads each by name: differs
// on purpose.
import { describe, expect, it } from "@effect/vitest";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import { FakeGitHub } from "./fakeGitHub.ts";
import { headersOf, OLD_CONFIG } from "./routes.ts";
import { exitRow, known, project, REPOS, summaryOf } from "./seed.ts";
import { app, github, HOUR, req, session, T0 } from "./support.ts";
import { seed } from "./walk.ts";

const ID = REPOS.readable.repoId;

/** The settings `propose_repo_config` writes. */
const SETTINGS = {
  label: "mergeloop",
  batch_size: 4,
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  fix_ci: true,
  fix_ci_attempts: 2,
  verify: [],
  branches: [],
  up_to_date_paths: [],
};
const COOKIE = { cookie: "mp_session=tok" };
const get = (path: string, headers: Record<string, string> = COOKIE) =>
  req("GET", path, { headers });

/** GitHub as the world's, but `o/r` is repo 1501 now, to the user's listing and to a token. */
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
      ? [
          200,
          "",
          JSON.stringify({
            id: 1501,
            full_name: "o/r",
            private: false,
            permissions: { pull: true, push: true, admin: true },
          }),
        ]
      : github(call);

/** Our rows: repo 501 at `o/r`, its queue on, and an exit of #7 an hour ago. */
const ours = Effect.gen(function* () {
  yield* known(1, ID, "o/r");
  yield* project([
    exitRow({ installationId: 1, repoId: ID }, 1, {
      pr: 7,
      outcome: "merged",
      at: T0 - HOUR,
      summary: summaryOf("PR 7", null),
      enqueuedAt: T0 - 2 * HOUR,
    }),
  ]);
});

const READS = [
  "/api/w/1/history?days=30",
  "/api/w/1/history?days=30&repo=o/r",
  "/api/w/1/history/stats?days=30",
  "/api/w/1/history/stats?days=30&repo=o/r",
  "/api/w/1/history/review?days=30",
  "/api/w/1/history/review?days=30&repo=o/r",
];

describe("the repo a read is about (differs from the Rust on purpose)", () => {
  it.effect(
    "is the one GitHub lists by id: our rows of another repo at the name show nothing",
    () =>
      Effect.gen(function* () {
        // The same reads in a world where we keep nothing of any repo.
        const empty = app({ github: reused });
        const none = yield* empty.run(
          Effect.gen(function* () {
            yield* session("tok");
            return yield* Effect.forEach(READS, (p) =>
              Effect.map(empty.fetch(get(p)), (r) => r.text),
            );
          }),
        );
        const a = app({ github: reused });
        const got = yield* a.run(
          Effect.gen(function* () {
            yield* session("tok");
            yield* ours;
            return yield* Effect.forEach(READS, (p) => Effect.map(a.fetch(get(p)), (r) => r.text));
          }),
        );
        expect(got).toEqual(none);
        // Our rows hold something to show, had the name been the id.
        const before = app();
        const shown = yield* before.run(
          Effect.gen(function* () {
            yield* session("tok");
            yield* ours;
            return (yield* before.fetch(get(READS[0] ?? ""))).text;
          }),
        );
        expect(shown).toContain('"number":7');
      }),
  );

  it.effect("a repo GitHub lists that our rows no longer hold shows none of its history", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        yield* ours;
        const exits = (path: string) =>
          Effect.map(a.fetch(get(path)), (r) => (JSON.parse(r.text) as { exits: unknown[] }).exits);
        expect(yield* exits("/api/w/1/history?days=30&repo=o/r")).toHaveLength(1);
        yield* (yield* Workspaces).forget(1, ID, T0);
        expect(yield* exits("/api/w/1/history?days=30&repo=o/r")).toEqual([]);
      }),
    );
  });

  it.effect(
    "lanes: asks no object of the repo our rows keep at the name, signed in or by token",
    () => {
      const a = app({ github: reused });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* ours;
          for (const path of ["/api/w/1/lanes", "/api/w/1/lanes?repo=o/r"])
            expect([path, (yield* a.fetch(get(path))).text]).toEqual([path, "[]"]);
          const bearer = { authorization: "Bearer ghp_y" };
          expect((yield* a.fetch(get("/api/w/1/lanes?repo=o/r", bearer))).text).toBe("[]");
          expect(a.lanes).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "update_repo: the repo GitHub names has no row of ours, so MergeLoop is off on it",
    () => {
      const a = app({ github: reused });
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          yield* ours;
          const res = yield* a.fetch(req("POST", "/api/w/1/repos/o/r/update", { headers: COOKIE }));
          expect([res.status, JSON.parse(res.text)]).toEqual([
            200,
            { skipped: "MergeLoop is off on this repo.", pulls: [], failed: null },
          ]);
        }),
      );
    },
  );

  it.effect.each([
    ["propose_repo_config", "PUT", "/api/w/1/repos/o/r/config"],
    ["update_repo_skill", "POST", "/api/w/1/repos/o/r/skill"],
  ] as const)(
    "%s queues its PR only where our row of the id GitHub names runs a queue",
    ([, method, path]) =>
      Effect.gen(function* () {
        // Our rows: repo 501 at `o/r`, its queue on. GitHub lists `o/r` to the user as `repoId`.
        const queuedFor = (repoId: number) => {
          const a = app({
            repo: new FakeGitHub({
              repoId,
              listing: [{ id: repoId, full_name: "o/r", private: false }],
              files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
            }),
          });
          return a.run(
            Effect.gen(function* () {
              yield* seed;
              yield* known(1, ID, "o/r");
              const res = yield* a.fetch(
                req(method, path, {
                  headers: { ...headersOf("user"), "content-type": "application/json" },
                  body: JSON.stringify(SETTINGS),
                }),
              );
              const view = JSON.parse(res.text) as { queued?: boolean; note?: string | null };
              return [res.status, view.queued, view.note];
            }),
          );
        };
        expect(yield* queuedFor(ID)).toEqual([200, true, null]);
        // Another repo at the name: ours of 501 is not asked, and nothing queues the PR.
        expect(yield* queuedFor(1501)).toEqual([200, false, "This repo does not queue yet."]);
      }),
  );
});
