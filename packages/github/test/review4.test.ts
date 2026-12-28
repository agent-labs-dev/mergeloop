// Not in the Rust suite: the final review of the client, each test written before its fix. Its
// point: a property is carried across steps as an invariant, never inferred from the last answer.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { App, revokeToken, scopedToken, Tokens } from "../src/auth/Tokens.ts";
import { GitHubFailed, GitHubNotFound, isBudgetExceeded, scrubUrls } from "../src/errors.ts";
import { GitHub } from "../src/GitHub.ts";
import { Api } from "../src/http/Api.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import { Reads } from "../src/Reads.ts";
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

/** Runs `effect` to its end, the clock a second at a time, real promises settling between. */
const passing = <A, E>(effect: Effect.Effect<A, E>, secs = 60) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let i = 0; i < secs && fiber.pollUnsafe() === undefined; i++) {
      yield* realTick;
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

const PR_AT = (head: string, commit: string | null, merged = true) =>
  ok(JSON.stringify({ merged, head: { sha: head }, merge_commit_sha: commit }));
const APP = ok('{"slug":"mergeloop"}');

/** An `Api` over scripted responses, with a fixed token. */
const viaApi = (responses: ReadonlyArray<Scripted>) => {
  const fake = scripted(responses);
  const layer = Api.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(fake.http),
  );
  return {
    ...fake,
    run: <A, E>(f: (a: Api["Service"]) => Effect.Effect<A, E>) => Effect.provide(Api.use(f), layer),
  };
};

describe("review 4", () => {
  // 1. Every `merged` is confirmed by the PR, for the head asked for.
  it.effect("aMergedAnswerOfA200IsConfirmedForOurHead", () =>
    Effect.gen(function* () {
      const theirs = withGitHub(
        [ok('{"status":"merged","details":{"sha":"m9"}}'), PR_AT("other", "m9")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect((yield* Effect.flip(theirs.effect))._tag).toBe("GitHubFailed");
      const ours = withGitHub(
        [ok('{"status":"merged","details":{"sha":"m1"}}'), PR_AT("abc", "m1")],
        (gh) => gh.merge(repo(), 7, "abc", "squash"),
      );
      expect(yield* ours.effect).toEqual({ kind: "merged", sha: "m1" });
      expect(ours.lines()).toEqual([
        "PUT /repos/o/r/pulls/7/merge-async",
        "GET /repos/o/r/pulls/7",
      ]);
    }),
  );

  it.effect("aPendingUuidOfAnotherMergeIsConfirmedWhenItSaysMerged", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [
          [409, "", '{"status":"pending","details":{"uuid":"u9"}}'],
          ok('{"status":"merged","details":{"sha":"m9"}}'),
          PR_AT("other", "m9"),
        ],
        (gh) =>
          Effect.gen(function* () {
            expect(yield* gh.merge(repo(), 7, "abc", "squash")).toEqual({
              kind: "pending",
              uuid: "u9",
            });
            return yield* Effect.flip(gh.mergeStatus(repo(), 7, "abc", "u9"));
          }),
      );
      expect((yield* effect)._tag).toBe("GitHubFailed");
    }),
  );

  it.effect("mergedAtOurHeadWithoutACommitYetIsTransientNeverRejected", () =>
    Effect.gen(function* () {
      for (const answer of [
        [405, "", '{"message":"Pull Request is not mergeable"}'] as Scripted,
        ok('{"status":"merged","details":{"sha":"m1"}}'),
        ok('{"status":"failed","details":{"message":"could not be completed"}}'),
      ]) {
        const { effect } = withGitHub([answer, PR_AT("abc", null)], (gh) =>
          gh.merge(repo(), 7, "abc", "squash"),
        );
        const e = yield* Effect.flip(effect);
        expect(e._tag, JSON.stringify(answer)).toBe("GitHubFailed");
        expect(e._tag === "GitHubFailed" && e.reason).toContain("merge commit");
      }
    }),
  );

  // 2. Redirects: the original method, and whether the token went every hop.
  it.effect("aWriteNeverLeavesTheApiHostHoweverManyHops", () =>
    Effect.gen(function* () {
      const fake = viaApi([
        [303, "location: https://api.github.com/after\r\n", ""],
        [302, "location: https://elsewhere.example/x\r\n", ""],
      ]);
      const e = yield* Effect.flip(fake.run((a) => a.request("POST", "/x", { a: 1 })));
      expect(e._tag === "GitHubFailed" && e.reason).toContain("another host");
      expect(fake.calls.length).toBe(2);
    }),
  );

  it.effect("aDirectHopOffHostOfAnyWriteIsRefused", () =>
    Effect.gen(function* () {
      for (const method of ["POST", "PUT", "DELETE", "PATCH"] as const) {
        for (const status of [301, 302, 303, 307, 308]) {
          const fake = viaApi([[status, "location: https://elsewhere.example/x\r\n", ""]]);
          const e = yield* Effect.flip(fake.run((a) => a.request(method, "/x", { a: 1 })));
          expect(e._tag, `${method} ${status}`).toBe("GitHubFailed");
          expect(fake.calls.length).toBe(1);
        }
      }
    }),
  );

  it.effect("aPutsMovedRedirectKeepsItsMethodAndBody", () =>
    Effect.gen(function* () {
      for (const status of [301, 302]) {
        const fake = viaApi([[status, "location: https://api.github.com/moved\r\n", ""], ok("{}")]);
        yield* fake.run((a) => a.request("PUT", "/x", { a: 1 }));
        expect([fake.calls[1]?.method, fake.calls[1]?.body], String(status)).toEqual([
          "PUT",
          '{"a":1}',
        ]);
      }
    }),
  );

  it.effect("anySchemeButHttpsIsRefused", () =>
    Effect.gen(function* () {
      for (const location of [
        "ftp://api.github.com/x",
        "ws://api.github.com/x",
        "data:text/plain,x",
        "file:///etc/x",
        "http://api.github.com/x",
      ]) {
        const fake = viaApi([[302, `location: ${location}\r\n`, ""]]);
        const e = yield* Effect.flip(fake.run((a) => a.request("GET", "/x")));
        expect(e._tag === "GitHubFailed" && e.reason, location).toContain("https");
      }
      // An upper-case scheme is https still.
      const fake = viaApi([[302, "location: HTTPS://api.github.com/y\r\n", ""], ok("{}")]);
      yield* fake.run((a) => a.request("GET", "/x"));
      expect(fake.calls[1]?.path).toBe("/y");
    }),
  );

  it.effect("a401ToARequestThatNoLongerCarriedTheTokenLeavesIt", () =>
    Effect.gen(function* () {
      let mints = 0;
      let invalidations = 0;
      const fake = answeredBy((call: Call) => {
        if (call.path.endsWith("/access_tokens")) {
          mints++;
          return ok(`{"token":"ghs_${mints}"}`, 201);
        }
        if (call.path === "/repos/o/r/pulls/7")
          return [302, "location: https://storage.example/a\r\n", ""];
        if (call.url.startsWith("https://storage.example")) {
          return [302, "location: https://api.github.com/repos/o/r/pulls/7/again\r\n", ""];
        }
        return [401, "", '{"message":"Requires authentication"}'];
      });
      const memory = Tokens.layerMemory(1).pipe(Layer.provide(appLayer(fake.http)));
      const counting = Layer.effect(
        Tokens,
        Effect.gen(function* () {
          const t = yield* Tokens;
          return Tokens.of({
            installationId: 1,
            token: t.token,
            invalidate: (x) => {
              invalidations++;
              return t.invalidate(x);
            },
          });
        }),
      ).pipe(Layer.provide(memory));
      const e = yield* Effect.flip(
        GitHub.use((gh) => gh.prBody(repo(), 7)).pipe(
          Effect.provide(clientLayer(fake.http, counting)),
        ),
      );
      expect(e._tag).toBe("GitHubFailed");
      expect(invalidations).toBe(0);
      expect(mints).toBe(1);
      // The hop back to the API host went without the token.
      expect(fake.calls.find((c) => c.path.endsWith("/again"))?.token).toBe("");
    }),
  );

  // 3. One scrubber, where every failure's text is built.
  it("theScrubberTakesEverySecretOutOfAUrl", () => {
    const text =
      "see https://h.example/a?sig=s3cr3t and https://user:pa55word@h.example/b and https://h.example/c#frag-s3cr3t and HTTPS://H.EXAMPLE/d?SIG=UPPER and Http://u:p@h.example";
    const out = scrubUrls(text);
    for (const secret of ["s3cr3t", "pa55word", "frag-", "UPPER", "u:p@"]) {
      expect(out, secret).not.toContain(secret);
    }
    expect(out).toContain("h.example/a");
  });

  it("aFailureScrubsWhateverItsReasonQuotes", () => {
    const echo = 'GET /x: 404 {"message":"see https://user:pa55word@h.example/a?sig=s3cr3t#frag"}';
    const failed = new GitHubFailed({ reason: echo });
    expect(failed.reason).not.toContain("pa55word");
    expect(failed.reason).not.toContain("s3cr3t");
    const notFound = new GitHubNotFound({ what: "https://h.example/a?sig=s3cr3t" });
    expect(notFound.what).not.toContain("s3cr3t");
  });

  it.effect(
    "noMethodOfEitherServiceQuotesASecretGithubEchoes",
    () =>
      Effect.gen(function* () {
        const echo = JSON.stringify({
          message:
            "see https://h.example/a?sig=s3cr3tSIG, https://user:pa55word@h.example/b, https://h.example/c#frag-s3cr3t, HTTPS://H.EXAMPLE/d?SIG=UPPERs3cr3t",
        });
        const SECRETS = [INSTALLATION_TOKEN, "s3cr3tSIG", "pa55word", "frag-s3cr3t", "UPPERs3cr3t"];
        const all: ReadonlyArray<(gh: Gh, r: Reads["Service"]) => Effect.Effect<unknown, unknown>> =
          [
            (gh) => gh.configFile(repo()),
            (gh) => gh.snapshot(repo(), { trigger: "mp", priority: "p", failed: "f" }),
            (gh) => gh.pullRequest(repo(), 7),
            (gh) => gh.stackLayers(repo(), 9),
            (gh) => gh.branchSha(repo(), "b"),
            (gh) => gh.pullHead(repo(), 7),
            (gh) => gh.behind(repo(), "a", "b"),
            (gh) => gh.diffId(repo(), "a", "b"),
            (gh) => gh.commits(repo(), "a", "b"),
            (gh) => gh.awaitingApproval(repo(), "s"),
            (gh) => gh.changesMatching(repo(), 7, ["x/"], true),
            (gh) => gh.branchRules(repo(), "main"),
            (gh) => gh.checks(repo(), "s"),
            (gh) => gh.workflowsRunning(repo(), "s"),
            (gh) => gh.checkListing(repo(), "s"),
            (gh) => gh.fixesUsed(repo(), 7),
            (gh) => gh.checkFailures(repo(), "s", ["gate"]),
            (gh) => gh.failedJobs(repo(), 1, ["gate"]),
            (gh) => gh.rerunFailedJobs(repo(), "s", 1),
            (gh) => gh.merge(repo(), 7, "abc", "squash"),
            (gh) => gh.mergeStatus(repo(), 7, "abc", "u"),
            (gh) => gh.mergedAs(repo(), 7, "h"),
            (gh) => gh.createBranch(repo(), "b", "s"),
            (gh) => gh.deleteBranch(repo(), "b"),
            (gh) => gh.fastForwardBranch(repo(), "b", "s"),
            (gh) => gh.mergeIntoBranch(repo(), "b", "h", "m"),
            (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"),
            (gh) => gh.commitTree(repo(), "c"),
            (gh) => gh.commit(repo(), "c"),
            (gh) => gh.createLabel(repo(), { name: "mp", color: "c", description: "" }),
            (gh) => gh.addLabel(repo(), 7, "mp"),
            (gh) => gh.removeLabel(repo(), 7, "mp"),
            (gh) => gh.stickyComment(repo(), 7, "x", Option.none()),
            (gh) => gh.stickyComment(repo(), 7, "x", Option.some(1)),
            (gh) => gh.commitMessages(repo(), 7),
            (gh) => gh.prBody(repo(), 7),
            (gh) => gh.unresolvedThreads(repo(), 7),
            (gh) => gh.setBody(repo(), 7, "b"),
            (gh) => gh.dismissReviewsMarked(repo(), 7, ["m"], "x"),
            (gh) => gh.approve(repo(), 7, "h", "b"),
            (_, r) => r.configFile(repo()),
            (_, r) => r.snapshotParts(repo(), { trigger: "mp", priority: "p", failed: "f" }),
            (_, r) => r.pullRequestNode(repo(), 7),
          ];
        let checked = 0;
        for (const status of [400, 401, 403, 404, 409, 410, 422, 500]) {
          const fake = answeredBy(() => [status, "", echo]);
          const layer = clientLayer(fake.http);
          for (const call of all) {
            const exit = yield* passing(
              GitHub.use((gh) => Reads.use((r) => call(gh, r))).pipe(Effect.provide(layer)),
            );
            expectNoSecret(Exit.isSuccess(exit) ? exit.value : exit.cause, SECRETS);
            checked++;
          }
          const app = appLayer(fake.http);
          for (const call of [
            scopedToken(1, 501, { contents: "read" }).pipe(Effect.provide(app)),
            revokeToken(Redacted.make(INSTALLATION_TOKEN)).pipe(Effect.provide(fake.http)),
          ] as ReadonlyArray<Effect.Effect<unknown, unknown>>) {
            const exit = yield* passing(call);
            expectNoSecret(Exit.isSuccess(exit) ? exit.value : exit.cause, SECRETS);
            checked++;
          }
        }
        expect(checked).toBe((all.length + 2) * 8);
      }),
    120_000,
  );

  // 4. A PR GitHub says exists is adopted only if it is the one this would have opened.
  const EXISTS: Scripted = [
    422,
    "",
    '{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"custom","message":"A pull request already exists for o:h."}]}',
  ];
  const openPr = (over: object) =>
    ok(
      JSON.stringify([
        {
          number: 12,
          draft: true,
          title: "t",
          user: { login: "mergeloop[bot]", type: "Bot" },
          ...over,
        },
      ]),
    );

  it.effect(
    "onlyOurDraftWithOurTitleIsAdopted",
    () =>
      Effect.gen(function* () {
        const ours = withGitHub([EXISTS, openPr({}), APP], (gh) =>
          gh.openDraftPr(repo(), "h", "main", "t", "b"),
        );
        expect(yield* ours.effect).toBe(12);
        // The bot's login is read only when the rest holds, and the author is a bot.
        for (const [over, reads] of [
          [{ user: { login: "ada", type: "User" } }, []],
          [{ user: { login: "other[bot]", type: "Bot" } }, [APP]],
          [{ draft: false }, []],
          [{ title: "a person's" }, []],
        ] as const) {
          const { effect } = withGitHub([EXISTS, openPr(over), ...reads], (gh) =>
            gh.openDraftPr(repo(), "h", "main", "t", "b"),
          );
          expect((yield* Effect.flip(effect))._tag, JSON.stringify(over)).toBe("GitHubFailed");
        }
      }),
    { timeout: 30_000 },
  );

  it.effect("anotherRefusalOfAPrIsNoRepeat", () =>
    Effect.gen(function* () {
      const { effect, calls } = withGitHub(
        [
          [
            422,
            "",
            '{"message":"Validation Failed","errors":[{"resource":"PullRequest","field":"head","code":"invalid"}]}',
          ],
        ],
        (gh) => gh.openDraftPr(repo(), "h", "main", "t", "b"),
      );
      expect((yield* Effect.flip(effect))._tag).toBe("GitHubFailed");
      expect(calls.length).toBe(1);
    }),
  );

  // 5. The App's identity, and its reads.
  it.effect("aSlugMissingOrEmptyIsAFailureNeverKept", () =>
    Effect.gen(function* () {
      for (const body of ['{"slug":""}', "{}", '{"slug":null}']) {
        const fake = scripted([ok(body), APP]);
        const [first, second] = yield* App.use((app) =>
          Effect.all([Effect.flip(app.botLogin), app.botLogin]),
        ).pipe(Effect.provide(appLayer(fake.http)));
        expect(first._tag, body).toBe("GitHubFailed");
        expect(second).toBe("mergeloop[bot]");
      }
    }),
  );

  it.effect("concurrentFirstCallersShareOneRead", () =>
    Effect.gen(function* () {
      const fake = answeredBy(() => APP);
      const logins = yield* App.use((app) =>
        Effect.all([app.botLogin, app.botLogin, app.botLogin], { concurrency: "unbounded" }),
      ).pipe(Effect.provide(appLayer(fake.http)));
      expect(logins).toEqual(Array(3).fill("mergeloop[bot]"));
      expect(fake.calls.length).toBe(1);
    }),
  );

  it.effect("aPathNotFromTheRootIsRefused", () =>
    Effect.gen(function* () {
      const fake = answeredBy(() => APP);
      const e = yield* Effect.flip(
        App.use((app) => app.get("app")).pipe(Effect.provide(appLayer(fake.http))),
      );
      expect(e._tag).toBe("GitHubFailed");
      expect(fake.calls.length).toBe(0);
    }),
  );

  const review = (id: number, user: object | null, state = "CHANGES_REQUESTED") => ({
    id,
    state,
    body: "<!-- mark -->",
    user,
  });

  it.effect("ourBotsLoginMatchesInAnyCase", () =>
    Effect.gen(function* () {
      const { effect } = withGitHub(
        [ok(JSON.stringify([review(1, { login: "MergeLoop[Bot]", type: "Bot" })])), APP, ok("{}")],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect(yield* effect).toBe(1);
    }),
  );

  // Mutations: the identity read before the Bot check; a re-read on any dismissal failure.
  it.effect("theIdentityIsReadOnlyForABotsReviewAndAReviewReReadOnlyOnA422", () =>
    Effect.gen(function* () {
      const human = withGitHub(
        [ok(JSON.stringify([review(1, { login: "ada", type: "User" })]))],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect(yield* human.effect).toBe(0);
      expect(human.lines()).toEqual(["GET /repos/o/r/pulls/7/reviews?per_page=100&page=1"]);
      const refused = withGitHub(
        [
          ok(JSON.stringify([review(1, { login: "mergeloop[bot]", type: "Bot" })])),
          APP,
          [403, "", "{}"],
        ],
        (gh) => gh.dismissReviewsMarked(repo(), 7, ["<!-- mark -->"], "x"),
      );
      expect((yield* Effect.flip(refused.effect))._tag).toBe("GitHubFailed");
      expect(refused.calls.length).toBe(3);
    }),
  );

  // 6. Mutation: the four-digit-year guard after an offset.
  it("aTimeBeforeYearZeroIsRefused", () => {
    expect(utcMillis("0000-01-01T00:00:00+01:00")).toBeUndefined();
    expect(utcMillis("0000-01-01T01:00:00+01:00")).toBe("0000-01-01T00:00:00.000Z");
  });

  // The budget sweep, widened to the reads of more than one request.
  it.effect("aSpentBudgetIsNeverADegradedRead", () =>
    Effect.gen(function* () {
      const page = (n: number, prefix: string) =>
        JSON.stringify(Array.from({ length: n }, (_, i) => ({ filename: `${prefix}${i}.ts` })));
      const snap = (numbers: ReadonlyArray<number>, next: string | null) =>
        ok(
          JSON.stringify({
            data: {
              repository: {
                id: "R",
                defaultBranchRef: { name: "main", target: { oid: "t" } },
                pullRequests: {
                  nodes: numbers.map((n) => ({ number: n, state: "CLOSED" })),
                  pageInfo: { hasNextPage: next !== null, endCursor: next },
                },
              },
            },
          }),
        );
      const commits = (n: number, next: string | null) =>
        ok(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  commits: {
                    pageInfo: { hasNextPage: next !== null, endCursor: next },
                    nodes: Array.from({ length: n }, (_, i) => ({ commit: { message: `m${i}` } })),
                  },
                },
              },
            },
          }),
        );
      const cases: ReadonlyArray<
        readonly [string, ReadonlyArray<Scripted>, (gh: Gh) => Effect.Effect<unknown, unknown>]
      > = [
        [
          "branchRules",
          [
            ok(
              '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"ci"}]}}]',
            ),
            ok('{"strict":true,"contexts":["b"]}'),
          ],
          (gh) => gh.branchRules(repo(), "main"),
        ],
        [
          "snapshot",
          [snap([1], "c1"), snap([2], null), snap([3], null)],
          (gh) => gh.snapshot(repo(), { trigger: "mp", priority: "p", failed: "f" }),
        ],
        [
          "checks",
          [
            ok(
              '{"total_count":1,"check_runs":[{"name":"ci","status":"completed","conclusion":"success","app":{"slug":"github-actions"},"check_suite":{"id":1}}]}',
            ),
            ok('{"total_count":0,"workflow_runs":[]}'),
            ok('{"total_count":0,"statuses":[]}'),
          ],
          (gh) => gh.checks(repo(), "s"),
        ],
        [
          "checkListing",
          [ok('{"total_count":0,"check_runs":[]}'), ok('{"total_count":0,"workflow_runs":[]}')],
          (gh) => gh.checkListing(repo(), "s"),
        ],
        [
          "changesMatching",
          [ok(page(100, "src/")), ok(page(3, "src/"))],
          (gh) => gh.changesMatching(repo(), 7, ["x/"], true),
        ],
        [
          "commitMessages",
          [commits(100, "c1"), commits(2, null)],
          (gh) => gh.commitMessages(repo(), 7),
        ],
        [
          "sticky edit 404",
          [
            ok(
              JSON.stringify({
                id: 1,
                user: { type: "Bot" },
                body: "<!-- mergeloop:status -->\n",
                issue_url: "https://api.github.com/repos/o/r/issues/7",
              }),
            ),
            [404, "", "{}"],
            ok("[]"),
            ok('{"id":4}', 201),
          ],
          (gh) => gh.stickyComment(repo(), 7, "x", Option.some(1)),
        ],
      ];
      for (const [name, responses, call] of cases) {
        const whole = withGitHub(responses, (gh) => countRequests(call(gh)));
        const [answer, need] = yield* whole.effect;
        expect(need, name).toBe(responses.length);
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
});
