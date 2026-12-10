// The repos of an installation a user can read, as GitHub lists them to the user, and where a
// page-numbered list ends: at a short page, or at its `total_count`, so a list of exactly a page's
// multiple asks for no page past it.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as User from "../src/user/index.ts";
import { answeredBy, type Scripted } from "./support/fake.ts";

const token = Redacted.make("ghu_user");

/** A listing of `total` repos, 100 a page, as GitHub pages it. */
const listing = (total: number) =>
  answeredBy((call): Scripted => {
    const page = Number(new URL(call.url).searchParams.get("page"));
    const from = (page - 1) * 100;
    const repos = Array.from({ length: Math.max(0, Math.min(100, total - from)) }, (_, i) => ({
      id: from + i + 1,
      full_name: `o/r${from + i + 1}`,
      private: (from + i) % 2 === 0,
    }));
    return [200, "", JSON.stringify({ total_count: total, repositories: repos })];
  });

const run = (total: number) => {
  const { http, calls } = listing(total);
  return {
    calls,
    effect: Effect.provide(
      Effect.flatMap(HttpClient.HttpClient, (c) => User.readableRepos(c, token, 7)),
      http,
    ),
  };
};

describe("the repos a user can read", () => {
  it.effect("are listed with their ids and privacy, with the user's token", () =>
    Effect.gen(function* () {
      const { effect, calls } = run(2);
      expect(yield* effect).toEqual({
        _tag: "Listed",
        repos: [
          { repoId: 1, fullName: "o/r1", private: true },
          { repoId: 2, fullName: "o/r2", private: false },
        ],
      });
      expect(calls.map((c) => `${c.token} ${c.path}`)).toEqual([
        "ghu_user /user/installations/7/repositories?per_page=100&page=1",
      ]);
    }),
  );

  it.effect("exactly 5,000 take 50 pages, and no 51st", () =>
    Effect.gen(function* () {
      const { effect, calls } = run(5000);
      const read = yield* effect;
      expect(read._tag === "Listed" ? read.repos.length : -1).toBe(5000);
      expect(calls).toHaveLength(50);
    }),
  );

  it.effect(
    "exactly a page takes one page; more than 5,000 are too many, said without a count",
    () =>
      Effect.gen(function* () {
        const one = run(100);
        const read = yield* one.effect;
        expect(read._tag === "Listed" ? read.repos.length : -1).toBe(100);
        expect(one.calls).toHaveLength(1);
        const many = run(5001);
        expect(yield* many.effect).toEqual({ _tag: "TooMany" });
        // The first page says how many: no other is asked for.
        expect(many.calls).toHaveLength(1);
      }),
  );
});

describe("a listing GitHub answers wrong", () => {
  it.effect("fails, and is never too many: a 5xx, or a repo without its id, name or privacy", () =>
    Effect.gen(function* () {
      const answer = (body: unknown, status = 200) =>
        answeredBy((): Scripted => [status, "", JSON.stringify(body)]);
      for (const [why, http] of [
        ["a 5xx", answer({ message: "down" }, 502)],
        ["no privacy", answer({ total_count: 1, repositories: [{ id: 1, full_name: "o/r" }] })],
        ["no id", answer({ total_count: 1, repositories: [{ full_name: "o/r", private: true }] })],
      ] as const) {
        const e = yield* Effect.flip(
          Effect.provide(
            Effect.flatMap(HttpClient.HttpClient, (c) => User.readableRepos(c, token, 7)),
            http.http,
          ),
        );
        expect([why, e._tag]).toEqual([why, "GitHubFailed"]);
      }
    }),
  );
});
