// Not in the Rust suite: the third review of the client, each test written before its fix, and
// the tests that kill the mutations that survived the second suite.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { Tokens } from "../src/auth/Tokens.ts";
import * as Client from "../src/Client.ts";
import { isBudgetExceeded } from "../src/errors.ts";
import { GitHub } from "../src/GitHub.ts";
import { Api } from "../src/http/Api.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { Reads } from "../src/Reads.ts";
import { utcMillis } from "../src/reads/checks.ts";
import { parseJson } from "../src/wire/json.ts";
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

type Gh = GitHub["Service"];

const withGitHub = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (gh: Gh) => Effect.Effect<A, E>,
) => {
  const fake = serve(responses);
  return { ...fake, effect: Effect.provide(GitHub.use(f), fake.layer) };
};

const ok = (body: string | null, status = 200): Scripted => [status, "", body];
const realTick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));

/**
 * Runs `effect` to its end, letting retries' waits pass, the App's real promises too: `step`
 * seconds at a time, until it ends or `secs` have passed.
 */
const passing = <A, E>(effect: Effect.Effect<A, E>, secs = 60, step = 1) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let i = 0; i < secs && fiber.pollUnsafe() === undefined; i += step) {
      yield* realTick;
      yield* TestClock.adjust(`${step} seconds`);
    }
    return yield* Fiber.join(fiber);
  });

const OUR_BOT = { login: "mergeloop[bot]", type: "Bot" };
const APP = ok('{"slug":"mergeloop","permissions":{"actions":"write"}}');
const STORAGE =
  "https://productionresultssa0.blob.core.windows.net/logs/1.txt?sv=2020&sig=s3cr3tSIG";

/** The client over memory tokens, minted through the App, which tests also reach. */
const minting = (answer: (call: Call, mints: number) => Scripted) => {
  let mints = 0;
  let invalidations = 0;
  const fake = answeredBy((call) => {
    if (call.path === "/app/installations/1/access_tokens") mints++;
    return answer(call, mints);
  });
  const memory = Tokens.layerMemory(1).pipe(Layer.provide(appLayer(fake.http)));
  const counting = Layer.effect(
    Tokens,
    Effect.gen(function* () {
      const t = yield* Tokens;
      return Tokens.of({
        installationId: t.installationId,
        token: t.token,
        invalidate: (token) => {
          invalidations++;
          return t.invalidate(token);
        },
      });
    }),
  ).pipe(Layer.provide(memory));
  const tokens = Layer.fresh(counting);
  const layer = Client.layer.pipe(
    Layer.provide(appLayer(fake.http)),
    Layer.provide(fake.http),
    Layer.provideMerge(tokens),
  );
  return { ...fake, layer, mints: () => mints, invalidations: () => invalidations };
};

const mintAnswer = (call: Call, mints: number): Scripted | undefined =>
  call.path.endsWith("/access_tokens") ? ok(`{"token":"ghs_${mints}"}`, 201) : undefined;

describe("review 3", () => {
  // 1a. A budget spent while reading why GitHub refused a rerun was folded into the reason.
  it.effect("aSpentBudgetIsNeverAReasonARerunWasRefused", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub([[403, "", '{"message":"no"}']], (gh) =>
        countRequests(gh.rerunFailedJobs(repo(), "s", 1), { limit: 1 }),
      );
      const exit = yield* Effect.exit(effect);
      expect(
        Exit.isFailure(exit) && isBudgetExceeded(Option.getOrThrow(Exit.findErrorOption(exit))),
      ).toBe(true);
    }),
  );

  // 1b. Only the statuses permanent for the run are a refusal.
  it.effect("aRerunIsRefusedOnlyOnThePermanentStatuses", () =>
    Effect.gen(function* () {
      for (const [responses, tag] of [
        [
          [
            [401, "", "{}"],
            [401, "", "{}"],
          ],
          "GitHubFailed",
        ],
        [[[408, "", "{}"]], "GitHubFailed"],
        [[[410, "", "{}"]], "GitHubFailed"],
        [[[400, "", "{}"]], "GitHubFailed"],
      ] as const) {
        const { effect } = withGitHub(responses, (gh) => gh.rerunFailedJobs(repo(), "s", 1));
        const exit = yield* Effect.exit(effect);
        expect(exit._tag, JSON.stringify(responses[0])).toBe("Failure");
        expect(Option.getOrThrow(Exit.findErrorOption(exit))).toMatchObject({ _tag: tag });
      }
    }),
  );

  // 1c. A rate limit while reading why is the call's failure.
  it.effect("aRateLimitWhileReadingWhyARerunWasRefusedFailsTheCall", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          [403, "", "{}"],
          [429, "retry-after: 30\r\n", ""],
        ],
        (gh) => gh.rerunFailedJobs(repo(), "s", 1),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubRateLimited");
    }),
  );

  // Mutation: the installation read's failure dropped from the reason.
  it.effect("aRerunRefusalSaysTheInstallationCouldNotBeRead", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [[403, "", '{"message":"Resource not accessible by integration"}'], APP, [404, "", "{}"]],
        (gh) => gh.rerunFailedJobs(repo(), "s", 1),
      );
      const outcome = yield* effect;
      // Unread, the permission may be granted: in doubt, not refused.
      expect(outcome.kind).toBe("inDoubt");
      const reason = outcome.kind === "inDoubt" ? outcome.reason : "";
      expect(reason).toContain("Resource not accessible by integration");
      expect(reason).toContain("reading the installation's permissions failed");
      expect(reason).toContain("/app/installations/1");
    }),
  );

  // 2. Redirects.
  it.effect("aMalformedLocationIsATypedFailure", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub([[302, "location: https://[nope\r\n", ""]], (gh) =>
        gh.prBody(repo(), 7),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubFailed");
      expect(calls.length).toBe(1);
    }),
  );

  it.effect("aHopThatIsNotHttpsIsRefused", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        [[302, "location: http://api.github.com/repos/o/r/pulls/7\r\n", ""]],
        (gh) => gh.prBody(repo(), 7),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("https");
      expect(calls.length).toBe(1);
    }),
  );

  it.effect("aWriteIsNeverRedirectedToAnotherHost", () =>
    Effect.gen(function* () {
      for (const status of [301, 302, 303, 307, 308]) {
        const { effect, calls } = withGitHub(
          [[status, "location: https://elsewhere.example/x\r\n", ""]],
          (gh) => gh.setBody(repo(), 7, "b"),
        );
        expect((yield* Effect.flip(effect))._tag, String(status)).toBe("GitHubFailed");
        expect(calls.length).toBe(1);
      }
    }),
  );

  // Mutations: 303/307/308 not treated as redirects; 303 and a POST's 301/302 not made a GET.
  it.effect("aRedirectWithinTheApiKeepsOrDropsTheMethodAsFetchDoes", () =>
    Effect.gen(function* () {
      const to = "location: https://api.github.com/repositories/1/x\r\n";
      for (const [method, status, want] of [
        ["PATCH", 307, "PATCH"],
        ["PATCH", 308, "PATCH"],
        ["PATCH", 301, "PATCH"],
        ["PATCH", 303, "GET"],
        ["POST", 301, "GET"],
        ["POST", 302, "GET"],
        ["POST", 307, "POST"],
      ] as const) {
        const fake = scripted([[status, to, ""], ok("{}")]);
        yield* Api.use((a) => a.request(method, "/x", { a: 1 })).pipe(
          Effect.provide(
            Api.layer.pipe(
              Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
              Layer.provide(fake.http),
            ),
          ),
        );
        const hop = fake.calls[1];
        expect([hop?.method, hop?.path], `${method} ${status}`).toEqual([
          want,
          "/repositories/1/x",
        ]);
        expect(hop?.body, `${method} ${status}`).toBe(want === "GET" ? "" : '{"a":1}');
        expect(hop?.token).toBe(INSTALLATION_TOKEN);
      }
    }),
  );

  it.effect("theHopCapAllowsWhatItSays", () =>
    Effect.gen(function* () {
      const to = (i: number): Scripted => [
        302,
        `location: https://api.github.com/hop/${i}\r\n`,
        "",
      ];
      const five = withGitHub([...[1, 2, 3, 4, 5].map(to), ok('{"body":"b"}')], (gh) =>
        gh.prBody(repo(), 7),
      );
      expect(yield* five.effect).toBe("b");
      expect(five.calls.length).toBe(6);
      // Mutation: the short-circuit removed, and too many redirects is retried, 5 x 6 requests.
      const six = withGitHub([1, 2, 3, 4, 5, 6].map(to), (gh) => gh.prBody(repo(), 7));
      const e = yield* Effect.flip(six.effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("more than 5 redirects");
      expect(six.calls.length).toBe(6);
    }),
  );

  it.effect("aRedirectsBodyIsReleasedAndFetchIsToldNotToFollow", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        [
          [302, "location: https://api.github.com/repositories/1/pulls/7\r\n", "moved here"],
          ok('{"body":"b"}'),
        ],
        (gh) => gh.prBody(repo(), 7),
      );
      yield* effect;
      expect(calls[0]?.released()).toBe(true);
      expect(calls.map((c) => c.redirect)).toEqual(["manual", "manual"]);
    }),
  );

  it.effect("a401FromAnotherHostLeavesTheTokenAlone", () =>
    Effect.gen(function* () {
      const fake = minting((call, mints) => {
        const minted = mintAnswer(call, mints);
        if (minted !== undefined) return minted;
        if (call.path.includes("/check-runs")) {
          return ok(
            '{"total_count":1,"check_runs":[{"id":1,"name":"gate","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{}}]}',
          );
        }
        if (call.path.includes("/actions/runs?")) return ok('{"total_count":0,"workflow_runs":[]}');
        if (call.path.endsWith("/logs")) return [302, `location: ${STORAGE}\r\n`, ""];
        if (call.url.startsWith("https://productionresultssa0")) return [401, "", "expired"];
        return ok('{"total_count":0,"statuses":[]}');
      });
      yield* GitHub.use((gh) => gh.checkFailures(repo(), "abc", ["gate"])).pipe(
        Effect.provide(fake.layer),
      );
      expect(fake.invalidations()).toBe(0);
      expect(fake.mints()).toBe(1);
    }),
  );

  // 3. The shared mint.
  it.effect("aMintersSpentBudgetMakesAWaiterMintForItself", () =>
    Effect.gen(function* () {
      const fake = minting((call, mints) => mintAnswer(call, mints) ?? ok("{}"));
      yield* Effect.gen(function* () {
        const minter = yield* Effect.forkChild(
          Effect.exit(
            countRequests(
              Tokens.use((t) => t.token),
              { limit: 0 },
            ),
          ),
        );
        yield* Effect.yieldNow;
        const waiter = yield* Effect.forkChild(Tokens.use((t) => t.token));
        for (let i = 0; i < 5; i++) yield* realTick;
        const spent = yield* Fiber.join(minter);
        expect(
          Exit.isFailure(spent) && isBudgetExceeded(Option.getOrThrow(Exit.findErrorOption(spent))),
        ).toBe(true);
        expect(Redacted.value(yield* Fiber.join(waiter))).toBe("ghs_1");
        expect(fake.mints()).toBe(1);
      }).pipe(Effect.provide(fake.layer));
    }),
  );

  it.effect("anInterruptedMinterMakesAWaiterMintForItself", () =>
    Effect.gen(function* () {
      const fake = minting((call, mints) => mintAnswer(call, mints) ?? ok("{}"));
      yield* Effect.gen(function* () {
        const minter = yield* Effect.forkChild(Tokens.use((t) => t.token));
        yield* Effect.yieldNow;
        const waiter = yield* Effect.forkChild(Tokens.use((t) => t.token));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(minter);
        for (let i = 0; i < 5; i++) yield* realTick;
        expect(Redacted.value(yield* Fiber.join(waiter))).toMatch(/^ghs_/);
      }).pipe(Effect.provide(fake.layer));
    }),
  );

  it.effect("aReplacementTokenThatIsRefusedIsForgottenToo", () =>
    Effect.gen(function* () {
      const fake = minting((call, mints) => mintAnswer(call, mints) ?? [401, "", "{}"]);
      yield* Effect.gen(function* () {
        expect((yield* Effect.flip(GitHub.use((gh) => gh.prBody(repo(), 7))))._tag).toBe(
          "GitHubFailed",
        );
        expect(fake.mints()).toBe(2);
        yield* Effect.flip(GitHub.use((gh) => gh.prBody(repo(), 7)));
        // `ghs_2` was refused: the next call mints anew.
        expect(fake.mints()).toBe(4);
      }).pipe(Effect.provide(fake.layer));
    }),
  );

  // Mutation: `invalidate` wiping a newer token.
  it.effect("invalidatingAnOldTokenLeavesTheNewerOne", () =>
    Effect.gen(function* () {
      const fake = minting((call, mints) => mintAnswer(call, mints) ?? ok("{}"));
      yield* Effect.gen(function* () {
        const tokens = yield* Tokens;
        const first = yield* tokens.token;
        yield* tokens.invalidate(first);
        expect(Redacted.value(yield* tokens.token)).toBe("ghs_2");
        yield* tokens.invalidate(first);
        expect(Redacted.value(yield* tokens.token)).toBe("ghs_2");
        expect(fake.mints()).toBe(2);
      }).pipe(Effect.provide(fake.layer));
    }),
  );

  // 4. What `merged` guarantees.
  const MERGED_AT = (head: string, commit: string | null) =>
    ok(JSON.stringify({ merged: true, head: { sha: head }, merge_commit_sha: commit }));

  it.effect("aMergedAnswerWithoutAShaIsConfirmedForOurHead", () =>
    Effect.gen(function* () {
      const ours = withGitHub(
        [ok('{"status":"merged","details":{}}'), MERGED_AT("abc", "m0")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect(yield* ours.effect).toEqual({ kind: "merged", sha: "m0" });
      expect(ours.calls.length).toBe(2);
      const other = withGitHub(
        [ok('{"status":"merged","details":{}}'), MERGED_AT("other", "m9")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect((yield* Effect.flip(other.effect))._tag).toBe("GitHubFailed");
      // Mutation: a merged PR without a commit read as merged, with an empty sha.
      const noCommit = withGitHub(
        [ok('{"status":"merged","details":{}}'), MERGED_AT("abc", null)],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect((yield* Effect.flip(noCommit.effect))._tag).toBe("GitHubFailed");
    }),
  );

  it.effect("aConflictSayingMergedIsConfirmedForOurHead", () =>
    Effect.gen(function* () {
      const other = withGitHub(
        [[409, "", '{"status":"merged","details":{"sha":"m9"}}'], MERGED_AT("other", "m9")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect((yield* Effect.flip(other.effect))._tag).toBe("GitHubFailed");
      const ours = withGitHub(
        [[409, "", '{"status":"merged","details":{"sha":"m1"}}'], MERGED_AT("abc", "m1")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect(yield* ours.effect).toEqual({ kind: "merged", sha: "m1" });
    }),
  );

  // Mutation: a pending answer without its uuid read as pending with an empty uuid.
  it.effect("aPendingMergeWithoutAUuidFails", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [[202, "", '{"status":"pending","details":{}}'], MERGED_AT("other", "m9")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      const e = yield* Effect.flip(effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("uuid");
    }),
  );

  // 5. Only MergeLoop's own requests for changes.
  const review = (
    id: number,
    user: { login: string; type: string } | null,
    body = "<!-- mark -->",
    state = "CHANGES_REQUESTED",
  ) => ({
    id,
    state,
    body,
    user,
  });

  it.effect("aHumansReviewQuotingTheMarkIsNotDismissed", () =>
    Effect.gen(function* () {
      const reviews = JSON.stringify([
        review(1, OUR_BOT),
        review(2, { login: "ada", type: "User" }, "you wrote <!-- mark -->"),
        review(3, { login: "other[bot]", type: "Bot" }),
        review(4, null),
        // Our bot's login, but not a bot: none of GitHub's, yet not ours.
        review(5, { login: "mergeloop[bot]", type: "User" }),
      ]);
      const { effect, lines } = withGitHub([ok(reviews), APP, ok("{}")], (gh) =>
        gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "cleared"),
      );
      expect(yield* effect).toBe(1);
      expect(lines()).toEqual([
        "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
        "GET /app",
        "PUT /repos/o/r/pulls/7/reviews/1/dismissals",
      ]);
    }),
  );

  it.effect("theBotsIdentityIsReadOnce", () =>
    Effect.gen(function* () {
      const reviews = JSON.stringify([review(1, OUR_BOT)]);
      const { effect, lines } = withGitHub(
        [ok(reviews), APP, ok("{}"), ok(reviews), ok("{}")],
        (gh) =>
          Effect.zip(
            gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
            gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
          ),
      );
      yield* effect;
      expect(lines().filter((l) => l === "GET /app").length).toBe(1);
    }),
  );

  it.effect("aReviewAlreadyDismissedIsSuccessAndTheRestAreDismissed", () =>
    Effect.gen(function* () {
      const reviews = JSON.stringify([review(1, OUR_BOT), review(2, OUR_BOT)]);
      const { effect, lines } = withGitHub(
        [
          ok(reviews),
          APP,
          [422, "", '{"message":"Can not dismiss a review that is not pending or approved"}'],
          ok(JSON.stringify(review(1, OUR_BOT, "<!-- mark -->", "DISMISSED"))),
          ok("{}"),
        ],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect(yield* effect).toBe(2);
      expect(lines()).toEqual([
        "GET /repos/o/r/pulls/7/reviews?per_page=100&page=1",
        "GET /app",
        "PUT /repos/o/r/pulls/7/reviews/1/dismissals",
        "GET /repos/o/r/pulls/7/reviews/1",
        "PUT /repos/o/r/pulls/7/reviews/2/dismissals",
      ]);
      // A 422 on a review not dismissed is the failure it says.
      const still = withGitHub(
        [
          ok(JSON.stringify([review(1, OUR_BOT)])),
          APP,
          [422, "", '{"message":"no"}'],
          ok(JSON.stringify(review(1, OUR_BOT))),
        ],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect((yield* Effect.flip(still.effect))._tag).toBe("GitHubFailed");
    }),
  );

  // Mutations: reading only the first page of reviews; their page cap removed.
  it.effect("reviewsAreReadPastTheFirstPageUpToTheirCap", () =>
    Effect.gen(function* () {
      const humans = JSON.stringify(
        Array.from({ length: 100 }, (_, i) =>
          review(100 + i, { login: "ada", type: "User" }, "lgtm", "APPROVED"),
        ),
      );
      const { effect } = withGitHub(
        [ok(humans), ok(JSON.stringify([review(1, OUR_BOT)])), APP, ok("{}")],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect(yield* effect).toBe(1);
      const endless = answeredBy(() => ok(humans));
      const e = yield* Effect.flip(
        GitHub.use((gh) => gh.dismissReviewsMarked(repo(), 7, ["m"], "x")).pipe(
          Effect.provide(clientLayer(endless.http)),
        ),
      );
      expect(e._tag === "GitHubFailed" && e.reason).toContain("more than 50 pages");
      expect(endless.calls.length).toBe(50);
    }),
  );

  // Mutation: retries turned off on a dismissal and on the comment's edit.
  it.effect("aDismissalAndACommentsEditAreRetried", () =>
    Effect.gen(function* () {
      const dismissal = withGitHub(
        [ok(JSON.stringify([review(1, OUR_BOT)])), APP, [502, "", ""], ok("{}")],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect(yield* passing(dismissal.effect)).toMatchObject({ _tag: "Success", value: 1 });
      const mine = JSON.stringify([
        { id: 5, user: { type: "Bot" }, body: "<!-- mergeloop:status -->\nx" },
      ]);
      const edit = withGitHub([ok(mine), [502, "", ""], ok("{}")], (gh) =>
        gh.stickyComment(repo(), 7, "y", Option.none()),
      );
      expect(yield* passing(edit.effect)).toMatchObject({ _tag: "Success", value: 5 });
    }),
  );

  // 6. A write sent once and lost to the network may have been done.
  it.effect("aSentOnceWriteLostToTheNetworkSaysGithubMayHaveDoneIt", () =>
    Effect.gen(function* () {
      const failing = (kind: "network" | "timeout") =>
        HttpClient.make((request) =>
          kind === "network"
            ? Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, description: "reset" }),
                }),
              )
            : Effect.never,
        );
      for (const kind of ["network", "timeout"] as const) {
        const layer = clientLayer(Layer.succeed(HttpClient.HttpClient, failing(kind)));
        const exit = yield* passing(
          GitHub.use((gh) => gh.approve(repo(), 7, "h", "b")).pipe(Effect.provide(layer)),
          70,
        );
        const e = Option.getOrThrow(Exit.findErrorOption(exit));
        expect((e as { reason: string }).reason, kind).toContain("GitHub may have done it");
      }
    }),
  );

  // 7. Timestamps and numbers.
  it("anImpossibleOffsetOrAnEarlyYearIsRefusedOrKept", () => {
    for (const bad of [
      "2026-12-03T10:00:00+99:99",
      "2026-12-03T10:00:00+25:00",
      "2026-12-03T10:00:00+00:60",
      "2026-12-03T10:00:60Z",
    ]) {
      expect(utcMillis(bad), bad).toBeUndefined();
    }
    expect(utcMillis("0050-06-01T00:00:00Z")).toBe("0050-06-01T00:00:00.000Z");
    expect(utcMillis("0001-01-01T00:00:00Z")).toBe("0001-01-01T00:00:00.000Z");
    expect(utcMillis("2026-12-03T10:00:00+14:00")).toBe("2026-12-02T20:00:00.000Z");
  });

  it("aNumberPastWhatADoubleHoldsIsRefused", () => {
    expect(() => parseJson('{"total_count":1e309}')).toThrow("total_count");
    expect(() => parseJson('{"x":-1e309}')).toThrow("x");
    expect(parseJson('{"x":1.5}')).toEqual({ x: 1.5 });
  });

  // Lost replies, made whole where the method can tell.
  it.effect("aBranchThatExistsAtOurShaWasCreated", () =>
    Effect.gen(function* () {
      const exists: Scripted = [422, "", '{"message":"Reference already exists"}'];
      const ours = withGitHub([exists, ok('{"object":{"sha":"s1"}}')], (gh) =>
        gh.createBranch(repo(), "b", "s1"),
      );
      yield* ours.effect;
      expect(ours.lines()).toEqual(["POST /repos/o/r/git/refs", "GET /repos/o/r/git/ref/heads/b"]);
      const elsewhere = withGitHub([exists, ok('{"object":{"sha":"s2"}}')], (gh) =>
        gh.createBranch(repo(), "b", "s1"),
      );
      const e = yield* Effect.flip(elsewhere.effect);
      expect(e._tag === "GitHubFailed" && e.reason).toContain("already exists");
      // Another 422 is no repeat: the branch is not read.
      const invalid = withGitHub([[422, "", '{"message":"Object does not exist"}']], (gh) =>
        gh.createBranch(repo(), "b", "s1"),
      );
      expect((yield* Effect.flip(invalid.effect))._tag).toBe("GitHubFailed");
      expect(invalid.calls.length).toBe(1);
    }),
  );

  it.effect("aDraftPrThatExistsIsTheOneOpened", () =>
    Effect.gen(function* () {
      const exists: Scripted = [
        422,
        "",
        '{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"A pull request already exists for o:h."}]}',
      ];
      const { effect, lines } = withGitHub(
        [
          exists,
          ok(
            '[{"number":12,"draft":true,"title":"t","user":{"login":"mergeloop[bot]","type":"Bot"}}]',
          ),
          APP,
        ],
        (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"),
      );
      expect(yield* effect).toBe(12);
      expect(lines()[1]).toBe("GET /repos/o/r/pulls?state=open&head=o%3Ah&base=main&per_page=1");
      const gone = withGitHub([exists, ok("[]")], (gh) =>
        gh.openDraftPr(repo(), "h", "main", "t", "b"),
      );
      expect((yield* Effect.flip(gone.effect))._tag).toBe("GitHubFailed");
    }),
  );

  // Mutations: empty values when GitHub's answer lacks them.
  it.effect("aCreatedMergeOrPrWithoutItsIdsFails", () =>
    Effect.gen(function* () {
      const merged = withGitHub([ok("{}", 201)], (gh) => gh.mergeIntoBranch(repo(), "b", "h", "m"));
      expect((yield* Effect.flip(merged.effect))._tag).toBe("GitHubFailed");
      const pr = withGitHub([ok("{}", 201)], (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"));
      expect((yield* Effect.flip(pr.effect))._tag).toBe("GitHubFailed");
    }),
  );

  // Mutations: errors other than 404 on the known comment ignored; the marker matched anywhere.
  it.effect("theKnownCommentsOtherErrorsFailAndTheMarkerMustLead", () =>
    Effect.gen(function* () {
      const comment = (body: string) =>
        JSON.stringify({
          id: 77,
          user: { type: "Bot" },
          body,
          issue_url: "https://api.github.com/repos/o/r/issues/7",
        });
      const readFails = withGitHub([[403, "", "{}"]], (gh) =>
        gh.stickyComment(repo(), 7, "x", Option.some(77)),
      );
      expect((yield* Effect.flip(readFails.effect))._tag).toBe("GitHubFailed");
      const editFails = withGitHub(
        [ok(comment("<!-- mergeloop:status -->\nold")), [403, "", "{}"]],
        (gh) => gh.stickyComment(repo(), 7, "x", Option.some(77)),
      );
      expect((yield* Effect.flip(editFails.effect))._tag).toBe("GitHubFailed");
      const quoted = JSON.stringify([
        { id: 5, user: { type: "Bot" }, body: "a bot quoting <!-- mergeloop:status -->" },
      ]);
      const { effect, lines } = withGitHub([ok(quoted), ok('{"id":9}', 201)], (gh) =>
        gh.stickyComment(repo(), 7, "x", Option.none()),
      );
      expect(yield* effect).toBe(9);
      expect(lines()[1]).toBe("POST /repos/o/r/issues/7/comments");
    }),
  );

  // Mutation: the comments' page cap removed.
  it.effect("theCommentSearchStopsAtItsCap", () =>
    Effect.gen(function* () {
      const page = JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({ id: i, user: { type: "User" }, body: "lgtm" })),
      );
      const endless = answeredBy(() => ok(page));
      const e = yield* Effect.flip(
        GitHub.use((gh) => gh.stickyComment(repo(), 7, "x", Option.none())).pipe(
          Effect.provide(clientLayer(endless.http)),
        ),
      );
      expect(e._tag === "GitHubFailed" && e.reason).toContain("more than 50 pages");
      expect(endless.calls.length).toBe(50);
    }),
  );

  // The worst case of `stickyComment`: the known id's read, its edit's 404, 50 pages, a post.
  it.effect("stickyCommentsWorstCaseIs53", () =>
    Effect.gen(function* () {
      const full = JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({ id: i, user: { type: "User" }, body: "lgtm" })),
      );
      const fake = answeredBy((call) => {
        if (call.method === "GET" && call.path === "/repos/o/r/issues/comments/77") {
          return ok(
            JSON.stringify({
              id: 77,
              user: { type: "Bot" },
              body: "<!-- mergeloop:status -->\n",
              issue_url: "https://api.github.com/repos/o/r/issues/7",
            }),
          );
        }
        if (call.method === "PATCH") return [404, "", "{}"];
        if (call.method === "POST") return ok('{"id":9}', 201);
        return call.path.endsWith("&page=50") ? ok("[]") : ok(full);
      });
      const [id, count] = yield* countRequests(
        GitHub.use((gh) => gh.stickyComment(repo(), 7, "x", Option.some(77))),
      ).pipe(Effect.provide(clientLayer(fake.http)));
      expect(id).toBe(9);
      expect(count).toBe(53);
    }),
  );

  // 1a, structural: with every budget up to a method's need, a call ends in its whole answer or
  // the budget's failure, never an answer it degraded.
  it.effect("aSpentBudgetIsNeverADegradedAnswer", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<
        readonly [string, ReadonlyArray<Scripted>, (gh: Gh) => Effect.Effect<unknown, unknown>]
      > = [
        [
          "rerun refused",
          [[403, "", "{}"], APP, ok('{"permissions":{"actions":"read"}}')],
          (gh) => gh.rerunFailedJobs(repo(), "s", 1),
        ],
        [
          "merge checked",
          [[405, "", '{"message":"no"}'], MERGED_AT("abc", "m1")],
          (gh) => gh.merge(repo(), 7, "abc", "squash"),
        ],
        [
          "merge unconfirmed",
          [ok('{"status":"merged","details":{}}'), MERGED_AT("abc", "m0")],
          (gh) => gh.merge(repo(), 7, "abc", "squash"),
        ],
        [
          "status checked",
          [ok('{"status":"failed"}'), MERGED_AT("abc", "m1")],
          (gh) => gh.mergeStatus(repo(), 7, "abc", "u"),
        ],
        [
          "branch exists",
          [[422, "", '{"message":"Reference already exists"}'], ok('{"object":{"sha":"s"}}')],
          (gh) => gh.createBranch(repo(), "b", "s"),
        ],
        [
          "pr exists",
          [
            [422, "", '{"errors":[{"message":"A pull request already exists for o:h."}]}'],
            ok(
              '[{"number":3,"draft":true,"title":"t","user":{"login":"mergeloop[bot]","type":"Bot"}}]',
            ),
            APP,
          ],
          (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"),
        ],
        [
          "dismissals",
          [
            ok(JSON.stringify([review(1, OUR_BOT), review(2, OUR_BOT)])),
            APP,
            [422, "", "{}"],
            ok(JSON.stringify(review(1, OUR_BOT, "", "DISMISSED"))),
            ok("{}"),
          ],
          (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
        ],
        [
          "sticky search",
          [[404, "", "{}"], ok("[]"), ok('{"id":4}', 201)],
          (gh) => gh.stickyComment(repo(), 7, "x", Option.some(1)),
        ],
        [
          "check failures",
          [
            ok(
              '{"total_count":1,"check_runs":[{"id":1,"name":"gate","status":"completed","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{"annotations_count":1}}]}',
            ),
            ok('{"total_count":0,"workflow_runs":[]}'),
            ok("[]"),
            [302, `location: ${STORAGE}\r\n`, ""],
            ok("##[error]x"),
            ok('{"total_count":0,"statuses":[]}'),
          ],
          (gh) => gh.checkFailures(repo(), "s", ["gate"]),
        ],
      ];
      for (const [name, responses, call] of cases) {
        const whole = withGitHub(responses, (gh) => countRequests(call(gh)));
        const [answer, need] = yield* whole.effect;
        for (let limit = 0; limit <= need; limit++) {
          const fake = answeredBy(
            (
              (i) => () =>
                responses[i++] ?? ok("{}")
            )(0),
          );
          const exit = yield* Effect.exit(
            GitHub.use((gh) => countRequests(call(gh), { limit })).pipe(
              Effect.provide(clientLayer(fake.http)),
            ),
          );
          if (limit < need) {
            const e = Exit.isFailure(exit)
              ? Option.getOrUndefined(Exit.findErrorOption(exit))
              : undefined;
            expect(isBudgetExceeded(e), `${name} with ${limit} of ${need}`).toBe(true);
          } else {
            expect(exit, `${name} with ${limit}`).toMatchObject({
              _tag: "Success",
              value: [answer, need],
            });
          }
        }
      }
    }),
  );

  // No secret, nor a signed URL's query, in what any method answers or fails with, whatever
  // GitHub answers: every status, a network failure, a timeout.
  it.effect(
    "noAnswerOrFailureHoldsASecret",
    () =>
      Effect.gen(function* () {
        const calls: ReadonlyArray<
          (gh: Gh, r: Reads["Service"]) => Effect.Effect<unknown, unknown>
        > = [
          (gh) => gh.rerunFailedJobs(repo(), "s", 1),
          (_, r) => r.pullRequestNode(repo(), 7),
          (_, r) => r.snapshotParts(repo(), { trigger: "mp", priority: "p", failed: "f" }),
          (gh) => gh.stickyComment(repo(), 7, "x", Option.none()),
          (gh) => gh.stickyComment(repo(), 7, "x", Option.some(1)),
          (gh) => gh.prBody(repo(), 7),
          (gh) => gh.checkFailures(repo(), "s", ["gate"]),
          (gh) => gh.merge(repo(), 7, "abc", "squash"),
          (gh) => gh.approve(repo(), 7, "h", "b"),
          (gh) => gh.createBranch(repo(), "b", "s"),
          (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"),
          (gh) => gh.dismissReviewsMarked(repo(), 7, ["m"], "x"),
        ];
        const behaviours: ReadonlyArray<
          readonly [
            string,
            (
              call: Call,
            ) => Effect.Effect<Scripted | "network", never> | Scripted | "network" | "hang",
          ]
        > = [
          ...[401, 403, 404, 408, 422, 500].map(
            (s) => [`status ${s}`, () => [s, "", '{"message":"no"}'] as Scripted] as const,
          ),
          ["network", () => "network"],
          ["timeout", () => "hang"],
          // Every log is redirected to signed storage, which fails.
          [
            "signed storage",
            (call: Call) =>
              call.path.endsWith("/check-runs?filter=latest&per_page=100&page=1")
                ? ok(
                    '{"total_count":1,"check_runs":[{"id":1,"name":"gate","conclusion":"failure","check_suite":{"id":9},"app":{"slug":"github-actions"},"output":{}}]}',
                  )
                : call.path.endsWith("/logs")
                  ? ([302, `location: ${STORAGE}\r\n`, ""] as Scripted)
                  : call.url.startsWith("https://productionresultssa0")
                    ? "network"
                    : ok('{"total_count":0,"workflow_runs":[],"statuses":[]}'),
          ],
          // GitHub refuses the rerun, and the App's permissions read fails.
          [
            "refused rerun",
            (call: Call) =>
              call.path.endsWith("/rerun-failed-jobs")
                ? [403, "", '{"message":"no"}']
                : [500, "", "{}"],
          ],
        ];
        const jwts = new Set<string>();
        let checked = 0;
        for (const [name, behave] of behaviours) {
          const client = HttpClient.make((request, url) =>
            Effect.suspend(() => {
              const auth = request.headers.authorization ?? "";
              if (auth.split(".").length === 3) jwts.add(auth.slice(7));
              const call = {
                method: request.method,
                url: url.href,
                path: `${url.pathname}${url.search}`,
              } as Call;
              const r = (behave as (c: Call) => Scripted | "network" | "hang")(call);
              if (r === "hang") return Effect.never;
              if (r === "network") {
                return Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request,
                      description: `reset by ${url.href}`,
                    }),
                  }),
                );
              }
              const [status, headers, body] = r;
              const h = headers
                .split("\r\n")
                .filter((l) => l !== "")
                .map(
                  (l) =>
                    [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1).trim()] as [
                      string,
                      string,
                    ],
                );
              return Effect.succeed(
                HttpClientResponse.fromWeb(request, new Response(body, { status, headers: h })),
              );
            }),
          );
          const layer = clientLayer(Layer.succeed(HttpClient.HttpClient, client));
          for (const call of calls) {
            const exit = yield* passing(
              GitHub.use((gh) => Reads.use((r) => call(gh, r))).pipe(Effect.provide(layer)),
              name === "timeout" ? 900 : 60,
              name === "timeout" ? 10 : 1,
            );
            const shown = Exit.isSuccess(exit) ? exit.value : exit.cause;
            expectNoSecret(shown, [INSTALLATION_TOKEN, "s3cr3tSIG", "sv=2020", ...jwts]);
            checked++;
          }
        }
        expect(jwts.size).toBeGreaterThan(0);
        expect(checked).toBe(calls.length * behaviours.length);
      }),
    120_000,
  );
});
