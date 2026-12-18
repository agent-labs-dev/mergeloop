// `/api/v1` through the app, against the Rust's tests of `crates/web/src/lib.rs` and `v1.rs`, by
// name. The read behind it is `PullStatus`'s (`pullStatus.test.ts`).
//
// Unlike the Rust, on purpose, each where its test says: the allowance is `x-ratelimit-limit`
// alone, 84 a minute (`v1.ts`), so `x-ratelimit-remaining` is not sent; and a PR number past 32
// bits is refused.
import { describe, expect, it } from "@effect/vitest";
import { Lane, RepoName } from "@mergeloop/core";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { POLICIES } from "../src/index.ts";
import { laneView } from "../src/laneViews.ts";
import type { QueueRead } from "../src/pullStatus.ts";
import { Stripe } from "../src/Stripe.ts";
import { fresh } from "../src/v1.ts";
import { MAX_BATCH, numbersOf } from "../src/v1Routes.ts";
import { headersOf, TOKENS } from "./routes.ts";
import { known, REPOS } from "./seed.ts";
import { type AppOptions, app, github, PUBLIC_URL, req, session } from "./support.ts";

const ID = REPOS.readable.repoId;
const decodeEntry = Schema.decodeUnknownSync(Lane.Entry);
const entry = (number: number, state: Lane.EntryState, layers: Array<number> = []): Lane.Entry => ({
  ...decodeEntry({ number, priority: number === 5, state: "Waiting", layers }),
  state,
});

/** The Rust test's lane and exits, as the repo's object answers them. */
const read: QueueRead = {
  lanes: [
    Effect.runSync(
      laneView(
        "o/r",
        "main",
        {
          ...Lane.emptyLane,
          entries: [
            entry(
              7,
              { kind: "held", hold: { kind: "layer", number: 6, hold: { kind: "draft" } } },
              [6, 7],
            ),
            entry(5, { kind: "waiting" }),
            entry(4, { kind: "active" }),
          ],
          batchPr: Option.some(99),
        },
        { kinds: () => Effect.succeed([]), review: () => Option.none() },
      ),
    ),
  ],
  exits: [
    { pr: 8, outcome: "merged", detail: "abc", at: "2026-12-01T00:00:00.000Z" },
    { pr: 9, outcome: "ejected", detail: "checks failed", at: "2026-12-01T00:01:00.000Z" },
    { pr: 5, outcome: "ejected", detail: "old", at: "2026-12-01T00:02:00.000Z" },
  ],
};

/** GitHub as the Rust's `v1_router` has it, and `o/off`, which the caller reads, without the App. */
const world = (options: AppOptions = {}) =>
  app({
    github: (call) =>
      call.path === "/repos/o/off"
        ? [200, "", JSON.stringify({ id: 777, full_name: "o/off", private: false })]
        : call.path === "/repos/o/off/installation"
          ? [404, "", "{}"]
          : github(call),
    ...options,
  });

const BEARER = headersOf("token");
const get = (path: string, headers: Record<string, string> = BEARER) =>
  req("GET", path, { headers });
const json = (text: string) => JSON.parse(text) as Record<string, unknown>;

describe("crates/web/src/lib.rs", () => {
  it.effect("v1_says_where_each_pr_is", () => {
    const a = world({ queueRead: () => read });
    return a.run(
      Effect.gen(function* () {
        yield* known(1, ID, "o/r");
        const res = yield* a.fetch(get("/api/v1/repos/o/r/pulls/6"));
        expect(res.status).toBe(200);
        // Unlike the Rust: the allowance's limit alone, its own.
        expect(res.headers["x-ratelimit-limit"]).toBe(String(POLICIES.v1.limit));
        expect(res.headers["x-ratelimit-remaining"]).toBeUndefined();
        expect([res.headers["cache-control"], res.headers.vary]).toEqual([
          "private, no-cache",
          "authorization, cookie",
        ]);
        const etag = res.headers.etag ?? "";
        expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
        expect(json(res.text)).toEqual({
          repo: "o/r",
          number: 6,
          url: `${PUBLIC_URL}/o/r/pull/6`,
          mergeloop: {
            state: "on",
            installed: true,
            has_config: true,
            override: null,
            config_error: null,
            hold: null,
            missing_key: null,
          },
          queue: {
            trunk: "main",
            state: "held",
            stage: null,
            hold: { reason: "draft", layer: 6, message: "#6 is not ready: the PR is a draft" },
            priority: false,
            position: 3,
            stack: { id: 7, layers: [6, 7] },
            batch_pr: null,
          },
          merged: null,
          ejected: null,
        });
        // Its keys in the Rust's order.
        expect(Object.keys(json(res.text))).toEqual([
          "repo",
          "number",
          "url",
          "mergeloop",
          "queue",
          "merged",
          "ejected",
        ]);
        // Unchanged: nothing to send again.
        const again = yield* a.fetch(
          get("/api/v1/repos/o/r/pulls/6", { ...BEARER, "if-none-match": etag }),
        );
        expect([again.status, again.headers.etag, again.text]).toEqual([304, etag, ""]);
        expect(again.headers["x-ratelimit-limit"]).toBe(String(POLICIES.v1.limit));

        const batch = yield* a.fetch(get("/api/v1/repos/o/r/pulls?numbers=4,5,8,9,10"));
        expect(batch.status).toBe(200);
        const pulls = json(batch.text).pulls as Array<
          Record<string, Record<string, unknown> | null>
        >;
        const at = (i: number, field: string) => pulls[i]?.[field];
        expect(at(0, "number")).toBe(4);
        expect(at(0, "queue")).toMatchObject({ state: "running", position: 1, batch_pr: 99 });
        expect(at(1, "queue")).toMatchObject({ state: "waiting", priority: true });
        expect(at(1, "ejected")).toBeNull();
        expect(at(2, "queue")).toBeNull();
        expect(at(2, "merged")?.sha).toBe("abc");
        expect(at(3, "ejected")?.reason).toBe("checks failed");
        expect(at(3, "merged")).toBeNull();
        // Never queued.
        for (const field of ["queue", "merged", "ejected"]) expect(at(4, field)).toBeNull();
      }),
    );
  });

  it.effect("v1_says_whether_a_repo_uses_mergeloop", () => {
    const a = world();
    return a.run(
      Effect.gen(function* () {
        const status = (path: string) =>
          Effect.map(a.fetch(get(path)), (res) => {
            expect([path, res.status]).toEqual([path, 200]);
            return json(res.text).mergeloop as Record<string, unknown>;
          });
        const off = yield* status("/api/v1/repos/o/off/pulls/1");
        expect([off.state, off.installed]).toEqual(["off", false]);
        // Installed, without a config file.
        const r = "/api/v1/repos/o/r/pulls/1";
        const noFile = yield* status(r);
        expect([noFile.state, noFile.installed]).toEqual(["off", true]);
        const w = yield* Workspaces;
        const repo = { repoId: ID, name: Option.getOrThrow(RepoName.parse("o/r")) };
        yield* w.setEnabled(1, repo, Option.some(true), 0);
        const forced = yield* status(r);
        expect([forced.state, forced.override]).toEqual(["on", "on"]);
        yield* w.setConfigError(1, ID, Option.some("bad yaml"));
        const paused = yield* status(r);
        expect([paused.state, paused.config_error]).toEqual(["paused", "bad yaml"]);
        yield* w.setEnabled(1, repo, Option.some(false), 0);
        const turnedOff = yield* status(r);
        expect([turnedOff.state, turnedOff.override]).toEqual(["off", "off"]);
      }),
    );
  });

  it.effect("v1_says_what_holds_or_stops_a_pr_before_it_is_queued", () => {
    const a = world();
    return a.run(
      Effect.gen(function* () {
        const status = Effect.map(a.fetch(get("/api/v1/repos/o/r/pulls/1")), (res) => {
          expect(res.status).toBe(200);
          return json(res.text).mergeloop as Record<string, unknown>;
        });
        yield* known(1, ID, "o/r");
        expect([(yield* status).hold, (yield* status).missing_key]).toEqual([null, null]);
        yield* (yield* Workspaces).setRepoRead(1, ID, true, [
          { task: "rebase", provider: "anthropic" },
        ]);
        const priv = yield* status;
        expect(priv.hold).toMatchObject({ reason: "no_subscription", layer: null });
        expect((priv.missing_key as { tasks: unknown }).tasks).toEqual([
          { task: "rebase", provider: "anthropic" },
        ]);
      }),
    );
  });

  it.effect("v1_holds_nothing_for_a_subscription_without_billing", () => {
    const a = world({ stripe: Stripe.off });
    return a.run(
      Effect.gen(function* () {
        yield* known(1, ID, "o/r");
        yield* (yield* Workspaces).setRepoRead(1, ID, true, [
          { task: "rebase", provider: "anthropic" },
        ]);
        const res = yield* a.fetch(get("/api/v1/repos/o/r/pulls/1"));
        const status = json(res.text).mergeloop as Record<string, unknown>;
        // Self-hosted, a private repo queues; the workspace still needs its own key.
        expect(status.hold).toBeNull();
        expect(status.missing_key).toMatchObject({ tasks: [{ task: "rebase" }] });
      }),
    );
  });

  it.effect("v1_takes_a_github_token_or_a_session", () => {
    const a = world();
    return a.run(
      Effect.gen(function* () {
        yield* session(TOKENS.user);
        const path = "/api/v1/repos/o/off/pulls/1";
        expect((yield* a.fetch(get(path, {}))).status).toBe(401);
        // The session's own GitHub token reads it, by header or by the dashboard's cookie.
        const byHeader = { authorization: `Bearer ${TOKENS.user}` };
        expect((yield* a.fetch(get(path, byHeader))).status).toBe(200);
        expect((yield* a.fetch(get(path, headersOf("user")))).status).toBe(200);
        expect((yield* a.fetch(get(path))).status).toBe(200);
        // A repo the caller cannot read on GitHub is no one's business of theirs: 404.
        expect((yield* a.fetch(get(`/api/v1/repos/${REPOS.unread.name}/pulls/1`))).status).toBe(
          404,
        );
        const bad = yield* a.fetch(get("/api/v1/repos/o/off/pulls?numbers=1,x"));
        expect([bad.status, bad.text]).toEqual([
          400,
          "`numbers` must be PR numbers, comma-separated.",
        ]);
      }),
    );
  });
});

describe("crates/web/src/v1.rs", () => {
  it("tagged: a caller has it already when If-None-Match names its ETag, weak or not, or any", () => {
    const etag = '"abc"';
    expect(fresh(etag, etag)).toBe(true);
    expect(fresh(`"other", W/${etag}`, etag)).toBe(true);
    expect(fresh("*", etag)).toBe(true);
    expect(fresh('"other"', etag)).toBe(false);
    expect(fresh(undefined, etag)).toBe(false);
  });

  it.effect("numbers_are_deduplicated_and_bounded", () =>
    Effect.gen(function* () {
      expect(yield* numbersOf("3, 1,3,")).toEqual([3, 1]);
      for (const bad of ["", "1,x", "-1", "1.5"])
        expect((yield* Effect.flip(numbersOf(bad))).message, bad).toBe(
          "`numbers` must be PR numbers, comma-separated.",
        );
      const many = Array.from({ length: MAX_BATCH + 1 }, (_, i) => String(i + 1)).join(",");
      expect((yield* Effect.flip(numbersOf(many))).message).toBe("At most 100 PRs at a time.");
      expect(
        yield* numbersOf(Array.from({ length: MAX_BATCH }, (_, i) => i + 1).join(",")),
      ).toHaveLength(MAX_BATCH);
    }),
  );

  it.effect("a PR number past 32 bits is refused (unlike the Rust, whose view cut it)", () =>
    Effect.gen(function* () {
      expect(yield* numbersOf("4294967295")).toEqual([4294967295]);
      expect((yield* Effect.flip(numbersOf("4294967296"))).message).toBe(
        "`numbers` must be PR numbers, comma-separated.",
      );
      const a = world();
      const res = yield* a.run(a.fetch(get("/api/v1/repos/o/r/pulls/4294967296")));
      expect([res.status, res.text]).toEqual([400, "The PR number must be a PR's."]);
    }),
  );
});
