// Not in the Rust suite: the fixes of the review of the read client, each failing before it, and
// the tests that kill the mutations that survived the first suite.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { App, revokeToken, type Token, Tokens } from "../src/auth/Tokens.ts";
import * as Checks from "../src/checks.ts";
import { isBudgetExceeded } from "../src/errors.ts";
import { GitHub } from "../src/GitHub.ts";
import { Api } from "../src/http/Api.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { utcMillis } from "../src/reads/checks.ts";
import { appLayer } from "./support/app.ts";
import {
  answeredBy,
  type Call,
  clientLayer,
  expectNoSecret,
  INSTALLATION_TOKEN,
  repo,
  type Scripted,
  scripted,
  serve,
} from "./support/fake.ts";

const withGitHub = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (gh: GitHub["Service"]) => Effect.Effect<A, E>,
) => {
  const fake = serve(responses);
  return { ...fake, effect: Effect.provide(GitHub.use(f), fake.layer) };
};

const ok = (body: string | null): Scripted => [200, "", body];

/** A turn of the real event loop, for a promise outside Effect's clock to settle. */
const realTick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
const NO_STATUSES = ok('{"total_count":0,"statuses":[]}');
const NO_WORKFLOW_RUNS = ok('{"total_count":0,"workflow_runs":[]}');

/** One failed GitHub Actions check run, `gate`, with nothing but its log to show. */
const GATE = ok(
  '{"total_count":1,"check_runs":[{"id":1,"name":"gate","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{}}]}',
);

describe("hardening", () => {
  // A1. The Rust reads no body as no log; Effect's stream of one fails, which was retried.
  it.effect("aJobLogWithNoBodyIsNoLog", () =>
    Effect.gen(function* () {
      for (const log of [ok(null), [204, "", null] as Scripted, ok("")]) {
        const { effect, calls } = withGitHub([GATE, NO_WORKFLOW_RUNS, log, NO_STATUSES], (gh) =>
          gh.checkFailures(repo(), "abc", ["gate"]),
        );
        expect(yield* effect).toEqual([{ name: "gate", details: "Check run: failure" }]);
        expect(calls.length).toBe(4);
      }
    }),
  );

  // A2. A header past what a date holds threw a defect; a wait of zero gave `until` = now.
  it.effect("aRateLimitPastWhatADateHoldsIsADay", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      for (const headers of [
        "retry-after: 9007199254740991\r\n",
        "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 9007199254740991\r\n",
      ]) {
        const { effect } = withGitHub([[429, headers, ""]], (gh) => gh.prBody(repo(), 7));
        const e = yield* Effect.flip(effect);
        expect(e._tag === "GitHubRateLimited" && e.until.epochMilliseconds).toBe(
          1_000_000 + 86_400_000,
        );
      }
    }),
  );

  it.effect("aRateLimitOfNoWaitStillLiftsAfterNow", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000_000);
      const { effect } = withGitHub([[429, "retry-after: 0\r\n", ""]], (gh) =>
        gh.prBody(repo(), 7),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag === "GitHubRateLimited" && e.until.epochMilliseconds).toBe(1_001_000);
    }),
  );

  // A3. Whole seconds lost the order of a check that finished in the second its rerun began.
  it.effect("aTimestampKeepsItsMilliseconds", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          ok(
            '{"total_count":1,"check_runs":[{"id":1,"name":"ci","status":"completed","conclusion":"success","completed_at":"2026-12-03T10:00:00.200Z","check_suite":{"id":10}}]}',
          ),
          ok(
            '{"total_count":1,"workflow_runs":[{"id":2,"workflow_id":7,"status":"in_progress","check_suite_id":10,"created_at":"c","run_started_at":"2026-12-03T10:00:00.800Z"}]}',
          ),
        ],
        (gh) => gh.checkListing(repo(), "abc"),
      );
      // `ci` finished before the attempt began: the attempt will run it again.
      expect(Checks.rerunning(yield* effect, ["ci"])).toBe(true);
    }),
  );

  it("aTimestampIsIsoOrNothing", () => {
    expect(utcMillis("2026-12-03T10:00:00Z")).toBe("2026-12-03T10:00:00.000Z");
    expect(utcMillis("2026-12-03T10:00:00.2Z")).toBe("2026-12-03T10:00:00.200Z");
    expect(utcMillis("2026-12-03T10:00:00.123456Z")).toBe("2026-12-03T10:00:00.123Z");
    expect(utcMillis("2026-12-03T11:30:00+01:30")).toBe("2026-12-03T10:00:00.000Z");
    expect(utcMillis("2026-12-03T00:30:00-01:00")).toBe("2026-12-03T01:30:00.000Z");
    for (const bad of [
      "1",
      "",
      "2026-12-03",
      "2026-12-03 10:00:00Z",
      "2026-02-30T10:00:00Z",
      "2026-12-03T24:00:00Z",
      "Tue, 03 Dec 2026 10:00:00 GMT",
    ]) {
      expect(utcMillis(bad), bad).toBeUndefined();
    }
  });

  it.effect("aTimestampThatIsNotIsoFailsTheListing", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          ok(
            '{"total_count":1,"check_runs":[{"id":1,"name":"ci","status":"completed","completed_at":"1"}]}',
          ),
          NO_WORKFLOW_RUNS,
        ],
        (gh) => gh.checkListing(repo(), "abc"),
      );
      const e = yield* Effect.flip(effect);
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(e._tag === "GitHubFailed" && e.reason).toContain("completed_at");
    }),
  );

  // A4. The Rust's `ScopedToken` requires `expires_at`; the token minted without one is revoked.
  it.effect("aScopedTokenWithoutAnExpiryOfGitHubsFormIsRevokedAndFails", () =>
    Effect.gen(function* () {
      for (const expiry of [
        {},
        { expires_at: null },
        { expires_at: 1_700_000_000 },
        { expires_at: "1" },
        { expires_at: "2026-02-30T00:00:00Z" },
        { expires_at: "" },
      ]) {
        const { http, calls } = scripted([
          [201, "", JSON.stringify({ token: "ghs_scoped", ...expiry })],
          [204, "", ""],
        ]);
        const e = yield* Effect.flip(
          App.use((app) =>
            app.mint(9, { repository_ids: [501], permissions: { contents: "read" } }),
          ).pipe(Effect.provide(appLayer(http))),
        );
        const what = JSON.stringify(expiry);
        expect(e._tag === "GitHubFailed" && e.reason, what).toContain("expires_at");
        expectNoSecret(e, ["ghs_scoped"]);
        expect(
          calls.map((c) => `${c.method} ${c.path} ${c.token}`),
          what,
        ).toEqual([
          `POST /app/installations/9/access_tokens ${calls[0]?.token}`,
          "DELETE /installation/token ghs_scoped",
        ]);
      }
      // A revoke that fails leaves the mint's failure as it is.
      const { http } = scripted([
        [201, "", '{"token":"ghs_scoped"}'],
        [403, "", '{"message":"no"}'],
      ]);
      const e = yield* Effect.flip(
        App.use((app) =>
          app.mint(9, { repository_ids: [501], permissions: { contents: "read" } }),
        ).pipe(Effect.provide(appLayer(http))),
      );
      expect(e._tag === "GitHubFailed" && e.reason).toContain("expires_at");
    }),
  );

  // A5. An id past 2^53 - 1 was read as absent, and each caller did something else with it.
  it.effect("anIdPastWhatJavaScriptHoldsFailsNamingIt", () =>
    Effect.gen(function* () {
      const big = "9007199254740993";
      const { effect } = withGitHub(
        [
          ok(
            `{"total_count":1,"jobs":[{"id":${big},"name":"gate","conclusion":"failure","html_url":"u","steps":[]}]}`,
          ),
          ok(`{"data":{"repository":{"pullRequest":{"number":${big}}}}}`),
          ok(`{"pull_requests":[{"number":${big},"state":"open"}]}`),
        ],
        (gh) =>
          Effect.gen(function* () {
            for (const call of [
              gh.failedJobs(repo(), 1, ["gate"]),
              gh.pullRequest(repo(), 7),
              gh.stackLayers(repo(), 9),
            ] as ReadonlyArray<Effect.Effect<unknown, unknown>>) {
              const e = yield* Effect.flip(call);
              expect(e).toMatchObject({ _tag: "GitHubFailed" });
              expect((e as { reason: string }).reason).toMatch(/`(id|number)` is past 2\^53 - 1/);
            }
          }),
      );
      yield* effect;
    }),
  );

  it.effect("aListWithoutATotalCountFails", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [ok('{"workflow_runs":[]}'), ok('{"workflow_runs":[]}')],
        (gh) =>
          Effect.gen(function* () {
            const e = yield* Effect.flip(gh.workflowsRunning(repo(), "abc"));
            expect(e._tag === "GitHubFailed" && e.reason).toContain("total_count");
            expect((yield* Effect.flip(gh.awaitingApproval(repo(), "abc")))._tag).toBe(
              "GitHubFailed",
            );
          }),
      );
      yield* effect;
    }),
  );

  /** The client over memory tokens minted through the App, answering as `answer` says. */
  const minted = (answer: (call: Call, mints: number) => Scripted) => {
    let mints = 0;
    const fake = answeredBy((call) => {
      if (call.path === "/app/installations/1/access_tokens") {
        mints++;
        return answer(call, mints);
      }
      return answer(call, mints);
    });
    const tokens = Tokens.layerMemory(1).pipe(Layer.provide(appLayer(fake.http)));
    const layer = clientLayer(fake.http, tokens);
    return { ...fake, layer, tokens, mints: () => mints };
  };

  // A6. A dead token was served until it expired; now a 401 replaces it, once.
  it.effect("aDeadTokenIsReplacedOnce", () =>
    Effect.gen(function* () {
      const fake = minted((call, mints) => {
        if (call.path.endsWith("/access_tokens")) return [201, "", `{"token":"ghs_${mints}"}`];
        return call.token === "ghs_1"
          ? [401, "", '{"message":"Bad credentials"}']
          : ok('{"body":"b"}');
      });
      const body = yield* GitHub.use((gh) => gh.prBody(repo(), 7)).pipe(Effect.provide(fake.layer));
      expect(body).toBe("b");
      expect(
        fake.calls.map(
          (c) => `${c.method} ${c.path} ${c.token.startsWith("ghs_") ? c.token : "jwt"}`,
        ),
      ).toEqual([
        "POST /app/installations/1/access_tokens jwt",
        "GET /repos/o/r/pulls/7 ghs_1",
        "POST /app/installations/1/access_tokens jwt",
        "GET /repos/o/r/pulls/7 ghs_2",
      ]);
    }),
  );

  it.effect("aSecond401Fails", () =>
    Effect.gen(function* () {
      const fake = minted((call, mints) =>
        call.path.endsWith("/access_tokens")
          ? [201, "", `{"token":"ghs_${mints}"}`]
          : [401, "", '{"message":"Bad credentials"}'],
      );
      const e = yield* Effect.flip(
        GitHub.use((gh) => gh.prBody(repo(), 7)).pipe(Effect.provide(fake.layer)),
      );
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expectNoSecret(e, ["ghs_1", "ghs_2"]);
      expect(fake.calls.length).toBe(4);
    }),
  );

  it.effect("callersFromColdShareOneMint", () =>
    Effect.gen(function* () {
      const fake = minted(() => [201, "", '{"token":"ghs_1"}']);
      const tokens = yield* Effect.all(
        Array.from({ length: 5 }, () => Tokens.use((t) => t.token)),
        { concurrency: "unbounded" },
      ).pipe(Effect.provide(fake.tokens));
      expect(tokens.map(Redacted.value)).toEqual(Array(5).fill("ghs_1"));
      expect(fake.mints()).toBe(1);
    }),
  );

  it.effect("callersWaitingOnAFailingMintShareItsFailure", () =>
    Effect.gen(function* () {
      const fake = minted(() => [500, "", "{}"]);
      const errors = yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.all(
            Array.from({ length: 4 }, () => Effect.flip(Tokens.use((t) => t.token))),
            { concurrency: "unbounded" },
          ),
        );
        // Each attempt signs a JWT with WebCrypto, a real promise: let it settle, then advance.
        for (let i = 0; i < 20; i++) {
          yield* realTick;
          yield* TestClock.adjust("1 second");
        }
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(fake.tokens));
      expect(errors.map((e) => e._tag)).toEqual(Array(4).fill("GitHubFailed"));
      // One mint and its retries, not one per caller.
      expect(fake.mints()).toBe(5);
    }),
  );

  // A7. Paging that an answer GitHub could give would run forever, or stop short in silence.
  it.effect("aCursorThatRepeatsOrIsEmptyFails", () =>
    Effect.gen(function* () {
      const commits = (cursor: string | null, n = 1) =>
        ok(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  commits: {
                    pageInfo: { hasNextPage: true, endCursor: cursor },
                    nodes: Array.from({ length: n }, () => ({ commit: { message: "m" } })),
                  },
                },
              },
            },
          }),
        );
      for (const [pages, why] of [
        [[commits("a"), commits("a")], "came again"],
        [[commits("")], "without a cursor"],
        [[commits(null)], "without a cursor"],
        [[commits("a", 0)], "empty page"],
      ] as const) {
        const { effect } = withGitHub(pages, (gh) => gh.commitMessages(repo(), 7));
        const e = yield* Effect.flip(effect);
        expect(e._tag === "GitHubFailed" && e.reason, why).toContain(why);
      }
    }),
  );

  it.effect("aSnapshotCursorThatRepeatsFails", () =>
    Effect.gen(function* () {
      const page = `{"data":{"repository":{"id":"R","defaultBranchRef":{"name":"main","target":{"oid":"t"}},"pullRequests":{"nodes":[{"number":1}],"pageInfo":{"hasNextPage":true,"endCursor":"c"}}}}}`;
      const { effect } = withGitHub([ok(page), ok(page)], (gh) =>
        gh.snapshot(repo(), { trigger: "mp", priority: "p", failed: "f" }),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("came again");
    }),
  );

  it.effect("aListPastItsPageCapFails", () =>
    Effect.gen(function* () {
      let page = 0;
      const fake = answeredBy(() => {
        page++;
        const runs = Array.from({ length: 100 }, (_, i) => ({
          id: page * 100 + i,
          status: "completed",
        }));
        return ok(JSON.stringify({ total_count: page * 100 + 1, workflow_runs: runs }));
      });
      const layer = clientLayer(fake.http);
      const e = yield* Effect.flip(
        GitHub.use((gh) => gh.workflowsRunning(repo(), "abc")).pipe(Effect.provide(layer)),
      );
      expect(e._tag === "GitHubFailed" && e.reason).toContain("more than 50 pages");
      expect(fake.calls.length).toBe(50);
    }),
  );

  // Mutation: `changesUnder` without its cap of 30 pages, GitHub's 3000 files, reads on.
  it.effect("changesUnderReadsAtMost30Pages", () =>
    Effect.gen(function* () {
      const fake = answeredBy(() =>
        ok(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ filename: `src/${i}.ts` })))),
      );
      const layer = clientLayer(fake.http);
      const under = yield* GitHub.use((gh) => gh.changesUnder(repo(), 7, "infra/")).pipe(
        Effect.provide(layer),
      );
      expect(under).toBe(false);
      expect(fake.calls.length).toBe(30);
      expect(fake.calls[29]?.path).toBe("/repos/o/r/pulls/7/files?per_page=100&page=30");
    }),
  );

  // A8. A log's redirect to its storage is a request: counted, and without the token.
  it.effect("aLogRedirectIsFollowedAndCountedWithoutTheToken", () =>
    Effect.gen(function* () {
      const storage = "https://productionresultssa0.blob.core.windows.net/logs/1.txt?sig=s3cr3t";
      const { effect, calls } = withGitHub(
        [
          GATE,
          NO_WORKFLOW_RUNS,
          [302, `location: ${storage}\r\n`, ""],
          ok("##[error]boom"),
          NO_STATUSES,
        ],
        (gh) => countRequests(gh.checkFailures(repo(), "abc", ["gate"])),
      );
      const [failures, n] = yield* effect;
      expect(failures[0]?.details).toContain("##[error]boom");
      expect(n).toBe(5);
      expect(calls[3]?.url).toBe(storage);
      expect(calls[3]?.headers.authorization).toBeUndefined();
      expect(calls[2]?.headers.authorization).toBe(`Bearer ${INSTALLATION_TOKEN}`);
    }),
  );

  // A redirect within GitHub's API, as for a renamed repo, keeps the token.
  it.effect("aRedirectWithinTheApiKeepsTheToken", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        [
          [301, "location: https://api.github.com/repositories/1/pulls/7\r\n", ""],
          ok('{"body":"b"}'),
        ],
        (gh) => gh.prBody(repo(), 7),
      );
      expect(yield* effect).toBe("b");
      expect(calls[1]?.path).toBe("/repositories/1/pulls/7");
      expect(calls[1]?.token).toBe(INSTALLATION_TOKEN);
    }),
  );

  it.effect("aCallPastItsBudgetFailsAtOnceAndIsNotRetried", () =>
    Effect.gen(function* () {
      // Within budget: the 502's retry goes out.
      const within = withGitHub([[502, "", ""], ok('{"body":"b"}')], (gh) =>
        countRequests(gh.prBody(repo(), 7), { limit: 2 }),
      );
      const fiber = yield* Effect.forkChild(within.effect);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toEqual(["b", 2]);
      // Past it: no wait, no second request.
      const past = withGitHub([[502, "", ""]], (gh) =>
        countRequests(gh.prBody(repo(), 7), { limit: 1 }),
      );
      const e = yield* Effect.flip(past.effect);
      expect(isBudgetExceeded(e)).toBe(true);
      expect(e).toMatchObject({ _tag: "GitHubFailed", limit: 1 });
      expect(past.calls.length).toBe(1);
      // A budget of none sends nothing.
      const none = withGitHub([], (gh) => countRequests(gh.prBody(repo(), 7), { limit: 0 }));
      expect(isBudgetExceeded(yield* Effect.flip(none.effect))).toBe(true);
    }),
  );

  // A10, `each_attempt_builds_the_request_anew`: the token is asked for on every attempt.
  it.effect("eachAttemptBuildsTheRequestAnew", () =>
    Effect.gen(function* () {
      let built = 0;
      const counting = Layer.succeed(
        Tokens,
        Tokens.of({
          installationId: 1,
          token: Effect.sync(() => {
            built++;
            return Redacted.make(INSTALLATION_TOKEN) as Token;
          }),
          invalidate: () => Effect.void,
        }),
      );
      const { http, calls } = scripted([[502, "", ""], ok("{}")]);
      const fiber = yield* Effect.forkChild(
        Api.use((a) => a.rest("GET", "/w")).pipe(
          Effect.provide(Api.layer.pipe(Layer.provide(counting), Layer.provide(http))),
        ),
      );
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(fiber);
      expect(built).toBe(2);
      expect(calls.length).toBe(2);
    }),
  );

  // A10, `a_rate_limit_waits_as_told_then_sends_again`'s POST: a retried request sends its body
  // again. Here a GraphQL query, retried as a read; the rate limit itself is no longer waited for.
  it.effect("aRetriedRequestSendsItsBodyAgain", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        [
          [502, "", ""],
          ok('{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]}}}}}'),
        ],
        (gh) => gh.unresolvedThreads(repo(), 7),
      );
      const fiber = yield* Effect.forkChild(effect);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toBe(0);
      expect(calls[0]?.body).not.toBe("");
      expect(calls[1]?.body).toBe(calls[0]?.body);
    }),
  );

  // Mutation: no per-attempt timeout, and an attempt GitHub never answers hangs the call.
  it.effect("anAttemptGithubNeverAnswersTimesOutAndIsRetried", () =>
    Effect.gen(function* () {
      let sent = 0;
      const hanging = HttpClient.make((request) =>
        Effect.suspend(() => {
          sent++;
          return sent === 1
            ? Effect.never
            : Effect.succeed(HttpClientResponse.fromWeb(request, new Response('{"body":"b"}')));
        }),
      );
      const layer = clientLayer(Layer.succeed(HttpClient.HttpClient, hanging));
      const fiber = yield* Effect.forkChild(
        GitHub.use((gh) => gh.prBody(repo(), 7)).pipe(Effect.provide(layer)),
      );
      yield* TestClock.adjust("60 seconds");
      expect(sent).toBe(1);
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toBe("b");
      expect(sent).toBe(2);
    }),
  );

  // Mutation: the cap of 5 upstream jobs in `checkFailures` removed.
  it.effect("aFailedGateBringsAtMostFiveOtherJobs", () =>
    Effect.gen(function* () {
      const run = (id: number, name: string) =>
        `{"id":${id},"name":"${name}","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"other"},"output":{}}`;
      const gate = `{"id":1,"name":"gate","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{}}`;
      const runs = `{"total_count":8,"check_runs":[${[gate, ...[2, 3, 4, 5, 6, 7, 8].map((i) => run(i, `job${i}`))].join(",")}]}`;
      const { effect } = withGitHub(
        [ok(runs), NO_WORKFLOW_RUNS, ok("gate log"), NO_STATUSES],
        (gh) => gh.checkFailures(repo(), "abc", ["gate"]),
      );
      const failures = yield* effect;
      expect(failures.map((f) => f.name)).toEqual(["gate", "job2", "job3", "job4", "job5", "job6"]);
    }),
  );

  // Mutation: a commit status that does not overwrite the check run of its name.
  it.effect("aCommitStatusOverwritesTheCheckRunOfItsName", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          ok(
            '{"total_count":1,"check_runs":[{"name":"ci","status":"completed","conclusion":"failure","app":{"slug":"other"}}]}',
          ),
          ok('{"total_count":1,"statuses":[{"context":"ci","state":"success"}]}'),
        ],
        (gh) => gh.checks(repo(), "abc"),
      );
      expect((yield* effect).byName.get("ci")).toBe("Passed");
    }),
  );

  // Mutation: `stackLayers` keeping a layer closed without merging.
  it.effect("aStackLeavesOutEveryLayerThatIsNotOpen", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          ok(
            '{"pull_requests":[{"number":1,"state":"closed"},{"number":2,"state":"open"},{"number":3,"state":"merged"},{"number":4,"state":"open"}]}',
          ),
        ],
        (gh) => gh.stackLayers(repo(), 9),
      );
      expect(yield* effect).toEqual([2, 4]);
    }),
  );

  // Mutation: a token in a failure's reason. No failure of any read holds it.
  it.effect("noFailureOfAnyReadHoldsTheToken", () =>
    Effect.gen(function* () {
      const reads: ReadonlyArray<(gh: GitHub["Service"]) => Effect.Effect<unknown, unknown>> = [
        (gh) => gh.configFile(repo()),
        (gh) => gh.snapshot(repo(), { trigger: "mp", priority: "p", failed: "f" }),
        (gh) => gh.pullRequest(repo(), 7),
        (gh) => gh.stackLayers(repo(), 9),
        (gh) => gh.branchSha(repo(), "main"),
        (gh) => gh.pullHead(repo(), 7),
        (gh) => gh.behind(repo(), "a", "b"),
        (gh) => gh.diffId(repo(), "a", "b"),
        (gh) => gh.commits(repo(), "a", "b"),
        (gh) => gh.awaitingApproval(repo(), "s"),
        (gh) => gh.changesUnder(repo(), 7, "x/"),
        (gh) => gh.branchRules(repo(), "main"),
        (gh) => gh.checks(repo(), "s"),
        (gh) => gh.workflowsRunning(repo(), "s"),
        (gh) => gh.checkListing(repo(), "s"),
        (gh) => gh.fixesUsed(repo(), 7),
        (gh) => gh.checkFailures(repo(), "s", ["gate"]),
        (gh) => gh.failedJobs(repo(), 1, ["gate"]),
        (gh) => gh.mergedAs(repo(), 7, "h"),
        (gh) => gh.commitTree(repo(), "c"),
        (gh) => gh.commit(repo(), "c"),
        (gh) => gh.commitMessages(repo(), 7),
        (gh) => gh.prBody(repo(), 7),
        (gh) => gh.unresolvedThreads(repo(), 7),
      ];
      let failures = 0;
      for (const status of [401, 403, 404, 422, 451]) {
        const fake = answeredBy(() => [status, "", '{"message":"no"}']);
        const layer = clientLayer(fake.http);
        for (const read of reads) {
          const exit = yield* Effect.exit(GitHub.use(read).pipe(Effect.provide(layer)));
          if (exit._tag === "Failure") {
            failures++;
            expectNoSecret(exit.cause);
          }
        }
      }
      expect(failures).toBeGreaterThan(80);
      // A failed revoke: a 404, as a 401 counts as revoked.
      const { http } = scripted([[404, "", '{"message":"Not Found"}']]);
      const e = yield* Effect.flip(
        revokeToken(Redacted.make(INSTALLATION_TOKEN)).pipe(Effect.provide(http)),
      );
      expectNoSecret(e);
    }),
  );
});
