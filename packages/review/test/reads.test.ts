// What the review reads of GitHub, for one repo (`Reads.ts`): each read's calls, what it makes
// of their answers, and every failure answered as the service failed it.
import { describe, expect, it } from "@effect/vitest";
import { type PrNumber, RepoConfig, RepoName, Review, ReviewSettings } from "@mergeloop/core";
import {
  CodeOwners,
  GitHubBudgetExceeded,
  GitHubFailed,
  GitHubNotFound,
  GitHubRateLimited,
  PullRequest,
} from "@mergeloop/github";
import { defaultSettings } from "@mergeloop/queue";
import { StoreError } from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { type ReadsOf, reads } from "../src/Reads.ts";
import { limitOf } from "../src/Worker.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));

const pr = (n: number, o: Partial<PullRequest.PullRequest> = {}): PullRequest.PullRequest => ({
  number: n as PrNumber,
  state: "OPEN",
  title: `PR ${n}`,
  body: "",
  isDraft: false,
  conflicting: false,
  fixCommits: 0,
  isCrossRepository: false,
  reviewDecision: Option.none(),
  baseRefName: "main",
  headRefName: `pr-${n}`,
  headRefOid: `h${n}`,
  labels: ["ship"],
  labelEvents: [],
  files: [],
  awaitsCodeOwner: false,
  stack: Option.none(),
  maintainerCanModify: false,
  headRepository: Option.none(),
  unresolvedThreads: 0,
  viewerDidAuthor: false,
  details: PullRequest.emptyPrDetails,
  ...o,
});

const actor = (login: string): PullRequest.Actor => ({ login, avatarUrl: "", typename: "User" });

/** A repo whose GitHub answers `prs` and what `o` says, each call logged. */
const world = (
  prs: Array<PullRequest.PullRequest>,
  o: {
    config?: RepoConfig.ConfigText;
    layers?: ReadonlyArray<number>;
    inLane?: boolean;
    review?: Option.Option<ReviewSettings.ReviewSettings>;
    owners?: string;
    key?: boolean;
    plan?: boolean;
    /** Every call fails with it. */
    fails?: unknown;
    /** The repo is private. */
    private?: boolean;
  } = {},
) => {
  const calls: Array<string> = [];
  /** The calls named here fail once each, with a plain failure. */
  const failOnce = new Set<string>();
  /** Each threads read's marks. */
  const marks: Array<ReadonlyArray<string>> = [];
  const call = <A>(name: string, a: () => A): Effect.Effect<A, never> =>
    Effect.suspend(() => {
      calls.push(name);
      if (failOnce.delete(name)) return Effect.fail(new GitHubFailed({ reason: "once" }) as never);
      return o.fails === undefined ? Effect.succeed(a()) : Effect.fail(o.fails as never);
    });
  const byNumber = (n: number) => {
    const found = prs.find((p) => p.number === n);
    if (found === undefined) throw new Error(`no PR ${n}`);
    return found;
  };
  const github: ReadsOf["github"] = {
    pullRequest: (_repo, n) => call(`pull ${n}`, () => byNumber(n)),
    configFile: () => call("config", () => o.config ?? RepoConfig.configTextNone()),
    stackLayers: (_repo, n) => call(`stack ${n}`, () => (o.layers ?? []) as Array<PrNumber>),
    branchSha: (_repo, branch) => call(`head ${branch}`, () => `sha-${branch}`),
    pullHead: (_repo, n) => call(`pull head ${n}`, () => `ref-${n}`),
  } as ReadsOf["github"];
  const reviewing: ReadsOf["reviewing"] = {
    threadsMarked: (_repo, n, m) =>
      call(`threads ${n}`, () => {
        marks.push(m);
        return [
          {
            id: "t1",
            resolved: true,
            resolvedBy: Option.none(),
            commentId: 1,
            body: "first",
            reply: Option.some({ login: "ada", body: "a reply" }),
          },
          {
            id: "t2",
            resolved: false,
            resolvedBy: Option.none(),
            commentId: 2,
            body: "second",
            reply: Option.none(),
          },
        ];
      }),
    filesChanged: (_repo, base, head) => call(`files ${base}..${head}`, () => 7),
    codeOwners: () =>
      call("codeowners", () =>
        o.owners === undefined ? Option.none() : Option.some(CodeOwners.parse("main", o.owners)),
      ),
    threadComments: (_repo, n) => call(`thread comments ${n}`, () => []),
    ourReviews: (_repo, n) =>
      call(`our reviews ${n}`, () => ({
        ours: ["a review"],
        others: [{ login: "ada", commitId: "c1", state: "APPROVED" }],
      })),
    firstFile: (_repo, n) => call(`first file ${n}`, () => Option.some("a.ts")),
  } as ReadsOf["reviewing"];
  const server = <A>(name: string, a: () => A) => call(name, a);
  return {
    calls,
    failOnce,
    marks,
    prs,
    r: reads({
      repo: REPO,
      github,
      reviewing,
      isPrivate: server("private", () => o.private ?? true),
      defaults: server("defaults", () => defaultSettings("ship")),
      workspaceReview: server("workspace review", () => o.review ?? Option.none()),
      inLane: (n) => server(`in lane ${n}`, () => o.inLane ?? true),
      hasKey: (p) => server(`key ${p}`, () => o.key ?? false),
      onPlan: (p) => server(`plan ${p}`, () => o.plan ?? false),
    }),
  };
};

describe("the PR as the review reads it", () => {
  it.effect("its head, fork, base, trunk, privacy and files; for the posts, its author", () =>
    Effect.gen(function* () {
      const layer = pr(3, {
        headRefOid: "abc",
        isCrossRepository: true,
        baseRefName: "pr-2",
        stack: Option.some({ number: 9 as PrNumber, baseRefName: "main" }),
        details: {
          ...PullRequest.emptyPrDetails,
          changedFiles: 12,
          author: Option.some(actor("ada")),
          requestedReviewers: [actor("rex")],
        },
      });
      const w = world([layer, pr(4)]);
      const now = {
        head: "abc",
        fork: true,
        base: "pr-2",
        trunk: "main",
        private: true,
        changedFiles: 12,
      };
      expect(yield* w.r.pull(3 as PrNumber)).toEqual(now);
      // Who it asks already, as GitHub shows them: not asked again.
      expect(yield* w.r.postPull(3 as PrNumber)).toEqual({
        ...now,
        author: Option.some("ada"),
        requested: ["rex"],
      });
      // One gone: none.
      expect((yield* w.r.postPull(4 as PrNumber)).author).toEqual(Option.none());
      expect(w.calls).toEqual(["pull 3", "private", "pull 3", "private", "pull 4", "private"]);
      // A public repo's: not private.
      expect((yield* world([pr(5)], { private: false }).r.pull(5 as PrNumber)).private).toBe(false);
    }),
  );
});

describe("the PR read by pull, for told and asked handed its value", () => {
  const pulls = (calls: ReadonlyArray<string>, n: number) =>
    calls.filter((c) => c === `pull ${n}`).length;

  it.effect(
    "the same read: the very value pull answered, of that PR; a failed pull answers none",
    () =>
      Effect.gen(function* () {
        const w = world([pr(1)]);
        const first = yield* w.r.pull(1 as PrNumber);
        // The label comes off on GitHub, and the next pull fails.
        w.prs[0] = pr(1, { labels: [] });
        w.failOnce.add("pull 1");
        expect(yield* Effect.flip(w.r.pull(1 as PrNumber))).toBeInstanceOf(GitHubFailed);
        // The first value is still its own read's truth: told and asked read it, not GitHub.
        expect((yield* w.r.told(1 as PrNumber, first)).requested).toBe(true);
        yield* w.r.asked(1 as PrNumber, first, []);
        expect(pulls(w.calls, 1)).toBe(2);
        // A value pull did not answer reads the PR afresh, as GitHub has it now.
        const made = { ...first };
        expect((yield* w.r.told(1 as PrNumber, made)).requested).toBe(false);
        expect(pulls(w.calls, 1)).toBe(3);
      }),
  );

  it.effect("each pull's value its own read: a later pull's, the later read", () =>
    Effect.gen(function* () {
      const w = world([pr(1, { labels: [] })]);
      const first = yield* w.r.pull(1 as PrNumber);
      w.prs[0] = pr(1);
      const second = yield* w.r.pull(1 as PrNumber);
      expect((yield* w.r.told(1 as PrNumber, first)).requested).toBe(false);
      expect((yield* w.r.told(1 as PrNumber, second)).requested).toBe(true);
      expect(pulls(w.calls, 1)).toBe(2);
    }),
  );

  it.effect("the posts' read kept for told as pull's is; one PR's value is not another's", () =>
    Effect.gen(function* () {
      const w = world([pr(1), pr(2)]);
      const posted = yield* w.r.postPull(1 as PrNumber);
      yield* w.r.told(1 as PrNumber, posted);
      expect(pulls(w.calls, 1)).toBe(1);
      const two = yield* w.r.pull(2 as PrNumber);
      yield* w.r.told(1 as PrNumber, two);
      expect(pulls(w.calls, 1)).toBe(2);
      yield* w.r.told(2 as PrNumber, two);
      expect(pulls(w.calls, 2)).toBe(1);
    }),
  );
});

describe("whether the PR is told to merge", () => {
  const NOW = {
    head: "h1",
    fork: false,
    base: "main",
    trunk: "main",
    private: false,
    changedFiles: 1,
  };

  it.effect(
    "open, labeled, in a lane: the settings, and the workspace's bars under the repo's",
    () =>
      Effect.gen(function* () {
        // Unlike the defaults, so a bar from the defaults would show.
        const saved = { ...ReviewSettings.DEFAULT_SETTINGS, require_resolved: false };
        expect(ReviewSettings.DEFAULT_SETTINGS.require_resolved).toBe(true);
        const w = world([pr(1)], { review: Option.some(saved) });
        const told = yield* w.r.told(1 as PrNumber, NOW);
        expect(told).toEqual({
          requested: true,
          settings: defaultSettings("ship"),
          bars: ReviewSettings.withOverrides(saved, defaultSettings("ship").review),
        });
        // In the Rust's order: the settings, then whether it is told to merge, then the bars.
        expect(w.calls).toEqual(["config", "defaults", "pull 1", "in lane 1", "workspace review"]);
        // None saved: the defaults' bars.
        const none = yield* world([pr(1)]).r.told(1 as PrNumber, NOW);
        expect(none.requested && none.bars).toEqual(
          ReviewSettings.withOverrides(
            ReviewSettings.DEFAULT_SETTINGS,
            defaultSettings("ship").review,
          ),
        );
      }),
  );

  it.effect(
    "reads no more once it knows: closed, no stack's layers nor lane; unlabeled, no lane",
    () =>
      Effect.gen(function* () {
        const stack = Option.some({ number: 9 as PrNumber, baseRefName: "main" });
        const closed = world([pr(1, { state: "CLOSED", labels: [], stack })], { layers: [1, 2] });
        expect(yield* closed.r.told(1 as PrNumber, NOW)).toEqual({ requested: false });
        expect(closed.calls).toEqual(["config", "defaults", "pull 1"]);
        const unlabeled = world([pr(1, { labels: [] })]);
        expect(yield* unlabeled.r.told(1 as PrNumber, NOW)).toEqual({ requested: false });
        expect(unlabeled.calls).toEqual(["config", "defaults", "pull 1"]);
      }),
  );

  it.effect("closed, unlabeled, or in no lane: not told, the workspace's settings not read", () =>
    Effect.gen(function* () {
      for (const [label, w] of [
        ["closed", world([pr(1, { state: "CLOSED" })])],
        ["merged", world([pr(1, { state: "MERGED" })])],
        ["unlabeled", world([pr(1, { labels: [] })])],
        ["in no lane", world([pr(1)], { inLane: false })],
      ] as const) {
        expect(yield* w.r.told(1 as PrNumber, NOW), label).toEqual({ requested: false });
        expect(w.calls, label).not.toContain("workspace review");
      }
    }),
  );

  it.effect("labeled through its stack: a layer's label tells it, its own read not again", () =>
    Effect.gen(function* () {
      const stack = Option.some({ number: 9 as PrNumber, baseRefName: "main" });
      const w = world(
        [pr(1, { labels: [], stack }), pr(2, { labels: [], stack }), pr(3, { stack })],
        { layers: [1, 2, 3] },
      );
      expect((yield* w.r.told(1 as PrNumber, NOW)).requested).toBe(true);
      expect(w.calls).toEqual([
        "config",
        "defaults",
        "pull 1",
        "stack 9",
        "pull 2",
        "pull 3",
        "in lane 1",
        "workspace review",
      ]);
      const none = world([pr(1, { labels: [], stack }), pr(2, { labels: [], stack })], {
        layers: [1, 2],
      });
      expect((yield* none.r.told(1 as PrNumber, NOW)).requested).toBe(false);
    }),
  );

  it.effect(
    "its config file's label, over the defaults; one that does not read: the defaults",
    () =>
      Effect.gen(function* () {
        const go = world([pr(1, { labels: ["go"] })], {
          config: { at: "current", text: Option.some("version: 1\nlabel: go\n") },
        });
        const told = yield* go.r.told(1 as PrNumber, NOW);
        expect(told.requested && told.settings.label).toBe("go");
        const broken = world([pr(1)], {
          config: { at: "current", text: Option.some("version: 1\nlabel: [\n") },
        });
        const fallen = yield* broken.r.told(1 as PrNumber, NOW);
        expect(fallen.requested && fallen.settings).toEqual(defaultSettings("ship"));
        // The repo's own review settings, over the workspace's.
        const strict = world([pr(1)], {
          config: {
            at: "current",
            text: Option.some("version: 1\nreview:\n  require_resolved: false\n"),
          },
        });
        const bars = yield* strict.r.told(1 as PrNumber, NOW);
        expect(bars.requested && bars.bars.require_resolved).toBe(false);
        expect(ReviewSettings.DEFAULT_SETTINGS.require_resolved).toBe(true);
      }),
  );
});

describe("what the worker reads besides the PR", () => {
  it.effect("MergeLoop's threads, a branch's head, the files changed", () =>
    Effect.gen(function* () {
      const w = world([]);
      expect(yield* w.r.threads(5 as PrNumber)).toEqual([
        { resolved: true, body: "first", reply: Option.some({ body: "a reply" }) },
        { resolved: false, body: "second", reply: Option.none() },
      ]);
      expect(yield* w.r.headOf("main")).toBe("sha-main");
      expect(yield* w.r.filesChanged("b", "h")).toBe(7);
      expect(w.calls).toEqual(["threads 5", "head main", "files b..h"]);
      // The threads read for the finding marks, either kind.
      expect(w.marks).toEqual([Review.FINDING_MARKS]);
    }),
  );

  it.effect("the credential: a plan's login first, else a key, else none", () =>
    Effect.gen(function* () {
      const plan = world([], { plan: true, key: true });
      expect(yield* plan.r.credential("openai")).toEqual(Option.some({ onPlan: true }));
      expect(plan.calls).toEqual(["plan openai"]);
      expect(yield* world([], { key: true }).r.credential("anthropic")).toEqual(
        Option.some({ onPlan: false }),
      );
      const none = world([]);
      expect(yield* none.r.credential("anthropic")).toEqual(Option.none());
      expect(none.calls).toEqual(["plan anthropic", "key anthropic"]);
    }),
  );
});

describe("whom a review asks", () => {
  const finding = (id: string, file: string, asked: boolean, also: ReadonlyArray<string> = []) =>
    ({
      finding: {
        id,
        file: Option.some(file),
        line: Option.none(),
        also_at: also.map((f) => ({ file: f, line: Option.none() })),
      },
      asked,
      sent_back: false,
    }) as unknown as Review.Judged;
  const NOW = {
    head: "h1",
    fork: false,
    base: "main",
    trunk: "main",
    private: false,
    changedFiles: 1,
  };

  it.effect("the code owners of every place it asks about, once each, never the author", () =>
    Effect.gen(function* () {
      const w = world(
        [
          pr(1, {
            details: {
              ...PullRequest.emptyPrDetails,
              author: Option.some(actor("Ada")),
              requestedReviewers: [actor("rex")],
            },
          }),
        ],
        { owners: "*.ts @ada @Bo ops@example.com\nlib/ @org/team @bo\n*.md @writer\n" },
      );
      const asked = yield* w.r.asked(1 as PrNumber, NOW, [
        finding("f1", "a.ts", true, ["lib/x.js"]),
        finding("f2", "z.md", false),
      ]);
      expect(asked).toEqual(["Bo", "org/team"]);
      expect(w.calls).toEqual(["pull 1", "codeowners"]);
    }),
  );

  it.effect("a place whose only owner is the author: nobody asked, no fallback", () =>
    Effect.gen(function* () {
      const w = world(
        [
          pr(1, {
            details: {
              ...PullRequest.emptyPrDetails,
              author: Option.some(actor("ada")),
              requestedReviewers: [actor("rex")],
            },
          }),
        ],
        { owners: "*.ts @Ada\n" },
      );
      expect(yield* w.r.asked(1 as PrNumber, NOW, [finding("f1", "a.ts", true)])).toEqual([]);
    }),
  );

  it.effect("none owning those places, or no file: the PR's requested reviewers", () =>
    Effect.gen(function* () {
      const requested = {
        ...PullRequest.emptyPrDetails,
        author: Option.some(actor("ada")),
        requestedReviewers: [actor("rex"), actor("ADA"), actor("Rex")],
      };
      for (const owners of [undefined, "docs/ @docs\n"]) {
        const w = world([pr(1, { details: requested })], owners === undefined ? {} : { owners });
        expect(yield* w.r.asked(1 as PrNumber, NOW, [finding("f1", "a.ts", true)])).toEqual([
          "rex",
        ]);
      }
    }),
  );
});

describe("what the posts read", () => {
  it.effect("the posts' told is the conclusion's, over the posts' own read of the PR", () =>
    Effect.gen(function* () {
      for (const [label, w, requested] of [
        ["open, labeled, in a lane", world([pr(1)]), true],
        ["closed", world([pr(1, { state: "CLOSED" })]), false],
        ["unlabeled", world([pr(1, { labels: [] })]), false],
        ["in no lane", world([pr(1)], { inLane: false }), false],
      ] as const) {
        const p = w.r.posts;
        expect(p.told, label).toBe(w.r.told);
        expect((yield* p.told(1 as PrNumber, yield* p.pull(1 as PrNumber))).requested, label).toBe(
          requested,
        );
        expect(
          w.calls.filter((c) => c === "pull 1"),
          label,
        ).toHaveLength(1);
      }
    }),
  );

  it.effect("the PR's pull ref, its threads, MergeLoop's reviews, its first file", () =>
    Effect.gen(function* () {
      const w = world([]);
      const p = w.r.posts;
      expect(p.repo).toBe(REPO);
      expect(yield* p.pullHead(5 as PrNumber)).toBe("ref-5");
      expect(yield* p.threads(5 as PrNumber)).toEqual([]);
      expect(yield* p.ourReviews(5 as PrNumber)).toEqual({
        ours: ["a review"],
        others: [{ login: "ada", commitId: "c1", state: "APPROVED" }],
      });
      expect(yield* p.firstFile(5 as PrNumber)).toEqual(Option.some("a.ts"));
      expect(w.calls).toEqual([
        "pull head 5",
        "thread comments 5",
        "our reviews 5",
        "first file 5",
      ]);
    }),
  );
});

describe("every read's failure, as the service failed it", () => {
  const NOW = {
    head: "h1",
    fork: false,
    base: "main",
    trunk: "main",
    private: false,
    changedFiles: 1,
  };
  const ERRORS = [
    ["a rate limit", new GitHubRateLimited({ until: DateTime.makeUnsafe(5_000) })],
    ["the calls' budget spent", new GitHubBudgetExceeded(100)],
    ["the PR not found", new GitHubNotFound({ what: "pull 1", pr: 1 })],
    ["GitHub failing", new GitHubFailed({ reason: "502 Bad Gateway" })],
    ["the store failing", new StoreError({ message: "busy" })],
  ] as const;

  it.effect("each read, each class: the very failure, a limit still a limit", () =>
    Effect.gen(function* () {
      for (const [label, e] of ERRORS) {
        const { r } = world([pr(1)], { fails: e });
        const each: ReadonlyArray<readonly [string, Effect.Effect<unknown, unknown>]> = [
          ["pull", r.pull(1 as PrNumber)],
          ["post pull", r.postPull(1 as PrNumber)],
          ["told", r.told(1 as PrNumber, NOW)],
          ["threads", r.threads(1 as PrNumber)],
          ["asked", r.asked(1 as PrNumber, NOW, [])],
          ["credential", r.credential("openai")],
          ["head", r.headOf("main")],
          ["files", r.filesChanged("a", "b")],
          ["pull head", r.posts.pullHead(1 as PrNumber)],
          ["thread comments", r.posts.threads(1 as PrNumber)],
          ["our reviews", r.posts.ourReviews(1 as PrNumber)],
          ["first file", r.posts.firstFile(1 as PrNumber)],
        ];
        for (const [read, effect] of each) {
          const failed = yield* Effect.flip(effect);
          expect(failed, `${read}, ${label}`).toBe(e);
          expect(Option.isSome(limitOf(failed)), `${read}, ${label}`).toBe(
            e instanceof GitHubRateLimited || e instanceof GitHubBudgetExceeded,
          );
        }
      }
    }),
  );
});
