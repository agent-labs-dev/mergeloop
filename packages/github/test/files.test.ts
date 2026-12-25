// `files.rs` against the fake: its one Rust test by name, and each read's and the proposal's
// contract: the requests in order, their bodies, what is MergeLoop's and what is left alone, and
// the most requests each makes.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { Tokens } from "../src/auth/Tokens.ts";
import * as Files from "../src/files.ts";
import { Api, graphqlBody } from "../src/http/Api.ts";
import { countRequests } from "../src/http/RequestCount.ts";
import * as User from "../src/user/index.ts";
import { appLayer } from "./support/app.ts";
import { answeredBy, INSTALLATION_TOKEN, repo, type Scripted, scripted } from "./support/fake.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const created = (body: unknown): Scripted => [201, "", JSON.stringify(body)];

const layerOver = (http: Layer.Layer<HttpClient.HttpClient>) =>
  Files.RepoFiles.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(appLayer(http)),
    Layer.provide(http),
  );

/** `f` over a fake that answers `responses` in order, and the request lines it got. */
const withFiles = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (files: Files.RepoFiles["Service"]) => Effect.Effect<A, E>,
) => {
  const { http, calls } = scripted(responses);
  return {
    calls,
    lines: () => calls.map((c) => `${c.method} ${c.path}`),
    effect: Effect.provide(Files.RepoFiles.use(f), layerOver(http)),
  };
};

const APP = ok({ slug: "mp" });
/** A query as the transport sends it: the Rust's, its cost asked too. */
const asked = (query: string) => (graphqlBody(query, null) as { query: string }).query;
const BOT = { login: "mp[bot]", type: "Bot" };
const HUMAN = { login: "ada", type: "User" };
const pr = (number: number, user: unknown, base = "main") => ({
  number,
  html_url: `https://github.com/o/r/pull/${number}`,
  user,
  base: { ref: base },
  head: { sha: `h${number}` },
});
const OPEN_PRS = "GET /repos/o/r/pulls?state=open&head=o:mergeloop/config&per_page=100";
const BRANCH = "GET /repos/o/r/branches/mergeloop%2Fconfig";
/** `mergeloop/config` at `sha`, by default as the App makes a commit through the API. */
const branch = (
  sha: string,
  o: { author?: unknown; committer?: string; verified?: boolean } = {},
): Scripted =>
  ok({
    name: "mergeloop/config",
    commit: {
      sha,
      author: o.author ?? BOT,
      committer: { login: o.committer ?? "web-flow" },
      commit: { verification: { verified: o.verified ?? true, reason: "valid" } },
    },
  });
const PROPOSAL: Files.Proposal = {
  base: { branch: "main", sha: "base" },
  files: [[".mergeloop/mergeloop.yml", "version: 1\n"]],
  removed: [],
  branch: "mergeloop/config",
  title: "Set up MergeLoop",
  body: "B",
};
const WRITES: ReadonlyArray<Scripted> = [
  created({ sha: "blob1" }),
  ok({ tree: { sha: "basetree" } }),
  created({ sha: "tree1" }),
  created({ sha: "commit1" }),
];

describe("crates/github/src/files.rs", () => {
  it.effect("the_config_file_is_at_the_new_path_before_the_old", () =>
    Effect.gen(function* () {
      const answer = (current: string | null, legacy: string | null) =>
        ok({
          data: {
            repository: {
              defaultBranchRef: {
                name: "main",
                target: {
                  oid: "abc",
                  c0: current === null ? null : { object: { text: current } },
                  c1: legacy === null ? null : { object: { text: legacy } },
                },
              },
            },
          },
        });
      const found = (c: string | null, l: string | null) =>
        Effect.map(
          withFiles([answer(c, l)], (f) => f.configFile(repo())).effect,
          (f) => [f.at, Option.getOrNull(f.file.text), f.file.branch, f.file.sha] as const,
        );
      expect(yield* found(null, null)).toEqual(["current", null, "main", "abc"]);
      expect(yield* found(null, "old")).toEqual(["legacy", "old", "main", "abc"]);
      expect(yield* found("new", "old")).toEqual(["current", "new", "main", "abc"]);
    }),
  );
});

describe("the reads", () => {
  it.effect("each sends the Rust's query", () =>
    Effect.gen(function* () {
      const { effect, calls } = withFiles(
        [
          ok({
            data: { repository: { defaultBranchRef: { name: "main", target: { oid: "s" } } } },
          }),
          ok({ data: { repository: { object: { text: "t" } } } }),
        ],
        (f) =>
          Effect.all([
            f.defaultBranchFile(repo(), ".agents/skills"),
            f.branchFile(repo(), "mergeloop/config", ".mergeloop/mergeloop.yml"),
          ]),
      );
      const [file, onBranch] = yield* effect;
      expect(Option.isNone(file.text)).toBe(true);
      expect(onBranch).toEqual(Option.some("t"));
      const bodies = calls.map((c) => JSON.parse(c.body) as { query: string; variables: unknown });
      expect(bodies[0]?.query).toBe(asked(Files.DEFAULT_BRANCH_FILE));
      expect(bodies[0]?.variables).toEqual({ owner: "o", name: "r", path: ".agents/skills" });
      expect(bodies[1]?.query).toBe(asked(Files.BRANCH_FILE));
      expect(bodies[1]?.variables).toEqual({
        owner: "o",
        name: "r",
        expr: "refs/heads/mergeloop/config:.mergeloop/mergeloop.yml",
      });
    }),
  );

  it.effect("a repo GitHub does not show is not found", () =>
    Effect.gen(function* () {
      const { effect } = withFiles([ok({ data: { repository: null } })], (f) =>
        f.configFile(repo()),
      );
      expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "GitHubNotFound" });
    }),
  );

  it.effect("objects come back by lookup; only the repo's own PR is one, the bot's ours", () =>
    Effect.gen(function* () {
      const lookups = [
        ["HEAD", ".agents"],
        ["HEAD", ".agents/skills/mergeloop"],
        ["refs/heads/mergeloop/skill", ".agents/skills/mergeloop/SKILL.md"],
        ["HEAD", ".claude"],
      ] as const;
      const answer = (author: unknown) =>
        ok({
          data: {
            repository: {
              defaultBranchRef: { name: "main", target: { oid: "h" } },
              pullRequests: {
                nodes: [
                  { number: 3, url: "u3", isCrossRepository: true, author: BOT },
                  {
                    number: 4,
                    url: "u4",
                    isCrossRepository: false,
                    baseRefName: "main",
                    headRefOid: "h4",
                    author,
                  },
                ],
              },
              o0: { __typename: "Tree", entries: [{ name: "SKILL.md", mode: 0o120000 }] },
              o1: { __typename: "Blob", text: "../x" },
              o2: null,
              o3: { __typename: "Commit" },
            },
          },
        });
      const bot = withFiles([answer({ __typename: "Bot", login: "MP" }), APP], (f) =>
        f.objectsAt(repo(), lookups, "mergeloop/skill"),
      );
      const found = yield* bot.effect;
      expect(found.head).toEqual({ branch: "main", sha: "h", text: Option.none() });
      expect(found.pullRequests).toEqual([
        { number: 4, url: "u4", base: "main", head: "h4", ours: true },
      ]);
      expect(found.objects).toEqual([
        Option.some({ _tag: "Tree", entries: [["SKILL.md", Files.SYMLINK_MODE]] }),
        Option.some({ _tag: "Blob", text: "../x" }),
        Option.none(),
        // A submodule: neither a file nor a dir.
        Option.some({ _tag: "Other", kind: "Commit" }),
      ]);
      const body = JSON.parse(bot.calls[0]?.body ?? "") as { query: string; variables: unknown };
      expect(body.query).toBe(asked(Files.objectsAtQuery(lookups)));
      expect(body.query).toContain(
        'o2: object(expression: "refs/heads/mergeloop/skill:.agents/skills/mergeloop/SKILL.md")',
      );
      expect(body.variables).toEqual({ owner: "o", name: "r", head: "mergeloop/skill" });

      // A person's PR, or another App's, is no PR of MergeLoop's.
      for (const author of [
        { __typename: "User", login: "mp" },
        { __typename: "Bot", login: "other" },
      ]) {
        const answers = author.__typename === "Bot" ? [answer(author), APP] : [answer(author)];
        const other = yield* withFiles(answers, (f) =>
          f.objectsAt(repo(), lookups, "mergeloop/skill"),
        ).effect;
        expect(other.pullRequests.map((p) => p.ours)).toEqual([false]);
      }
    }),
  );

  it.effect("a full page of PRs from the skill's branch is a failure, never the repo's all", () =>
    Effect.gen(function* () {
      const nodes = Array.from({ length: 100 }, (_, i) => ({
        number: i + 1,
        url: `u${i}`,
        isCrossRepository: true,
        author: { __typename: "User", login: "fork" },
      }));
      const { effect } = withFiles(
        [
          ok({
            data: {
              repository: {
                defaultBranchRef: { name: "main", target: { oid: "h" } },
                pullRequests: { nodes },
              },
            },
          }),
        ],
        (f) => f.objectsAt(repo(), [], "mergeloop/skill"),
      );
      expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "GitHubFailed" });
    }),
  );

  it.effect("the open PRs are every one of the repo's own branch, the bot's ours", () =>
    Effect.gen(function* () {
      const read = (answers: ReadonlyArray<Scripted>) =>
        withFiles(answers, (f) => f.openPrs(repo(), "mergeloop/config"));
      const none = read([ok([])]);
      expect(yield* none.effect).toEqual([]);
      expect(none.lines()).toEqual([OPEN_PRS]);
      expect(yield* read([ok([pr(7, BOT), pr(8, HUMAN, "release")]), APP]).effect).toEqual([
        { number: 7, url: "https://github.com/o/r/pull/7", base: "main", head: "h7", ours: true },
        {
          number: 8,
          url: "https://github.com/o/r/pull/8",
          base: "release",
          head: "h8",
          ours: false,
        },
      ]);
      // A bot named like ours, of a user's account, is not ours: GitHub's `type` says Bot.
      const fake = yield* read([ok([pr(7, { login: "mp[bot]", type: "User" })])]).effect;
      expect(fake.map((p) => p.ours)).toEqual([false]);
      // A hundred or more is past what one page shows: a failure, never a part.
      const many = Array.from({ length: 100 }, (_, i) => pr(i + 1, BOT));
      expect(yield* Effect.flip(read([ok(many)]).effect)).toMatchObject({
        _tag: "GitHubFailed",
      });
    }),
  );

  it.effect(
    "a branch's head is ours only as GitHub vouches: verified, by web-flow, the bot's",
    () =>
      Effect.gen(function* () {
        const head = (answers: ReadonlyArray<Scripted>) =>
          withFiles(answers, (f) => f.branchHead(repo(), "mergeloop/config"));
        const absent = head([[404, "", '{"message":"Branch not found"}']]);
        expect(yield* absent.effect).toEqual(Option.none());
        // The branch is one segment of the path: its slash encoded, as GitHub's documentation says.
        expect(absent.lines()).toEqual([BRANCH]);
        expect(yield* head([branch("s1"), APP]).effect).toEqual(
          Option.some({ sha: "s1", vouched: true }),
        );
        for (const [why, answers] of [
          // GitHub does not vouch for these: the bot's login is not even asked.
          ["unverified", [branch("s1", { verified: false })]],
          ["committed by a person", [branch("s1", { committer: "ada" })]],
          ["authored by a person", [branch("s1", { author: HUMAN })]],
          [
            "another App's",
            [branch("s1", { author: { login: "renovate[bot]", type: "Bot" } }), APP],
          ],
        ] as const) {
          expect(yield* head(answers).effect, why).toEqual(
            Option.some({ sha: "s1", vouched: false }),
          );
        }
      }),
  );
});

/** Runs `effect` to its end, letting retries' waits pass, as the write tests do. */
const passingTime = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    for (let i = 0; i < 40; i++) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 2)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

/** A ledger that knows `made`, as `branch sha`, and keeps what is recorded. */
const ledgerOf = (...made: ReadonlyArray<string>) => {
  const known = new Set(made);
  const recorded: Array<string> = [];
  const ledger: Files.Ledger = {
    made: (branch, sha) => Effect.succeed(known.has(`${branch} ${sha}`)),
    record: (branch, sha) =>
      Effect.sync(() => {
        known.add(`${branch} ${sha}`);
        recorded.push(`${branch} ${sha}`);
      }),
  };
  return { ledger, recorded };
};

const REPO = ok({ node_id: "R_501" });
const MOVED = ok({ data: { updateRefs: { clientMutationId: null } } });
/** The PR as GitHub answers its update: open into `main`, unless told otherwise. */
const updated = (n: number, o: { state?: string; base?: string } = {}) =>
  ok({ ...pr(n, BOT, o.base ?? "main"), state: o.state ?? "open" });

describe("a proposal", () => {
  it.effect(
    "creates a branch read as absent, recorded first, then opens the PR while it holds it",
    () =>
      Effect.gen(function* () {
        const p: Files.Proposal = {
          ...PROPOSAL,
          files: [
            [".mergeloop/mergeloop.yml", "version: 1\n"],
            [".agents/skills/mergeloop/SKILL.md", "skill ✓\n"],
          ],
          removed: [".agents/skills/mergepatrol/SKILL.md"],
        };
        const { ledger, recorded } = ledgerOf();
        const { effect, lines, calls } = withFiles(
          [
            ok([]),
            [404, "", '{"message":"Branch not found"}'],
            REPO,
            created({ sha: "blob1" }),
            created({ sha: "blob2" }),
            ok({ tree: { sha: "basetree" } }),
            created({ sha: "tree1" }),
            created({ sha: "commit1" }),
            created({ ref: "refs/heads/mergeloop/config" }),
            branch("commit1"),
            APP,
            created(pr(9, BOT)),
            branch("commit1"),
          ],
          (f) => f.proposeFile(repo(), p, ledger),
        );
        expect(yield* effect).toEqual({
          number: 9,
          url: "https://github.com/o/r/pull/9",
          head: "commit1",
        });
        expect(recorded).toEqual(["mergeloop/config commit1"]);
        expect(lines()).toEqual([
          OPEN_PRS,
          BRANCH,
          "GET /repos/o/r",
          "POST /repos/o/r/git/blobs",
          "POST /repos/o/r/git/blobs",
          "GET /repos/o/r/git/commits/base",
          "POST /repos/o/r/git/trees",
          "POST /repos/o/r/git/commits",
          "POST /repos/o/r/git/refs",
          BRANCH,
          "GET /app",
          "POST /repos/o/r/pulls",
          BRANCH,
        ]);
        const bodies = calls.map((c) => (c.body === "" ? null : JSON.parse(c.body)));
        expect(bodies.slice(3, 9)).toEqual([
          { content: Buffer.from("version: 1\n").toString("base64"), encoding: "base64" },
          { content: Buffer.from("skill ✓\n").toString("base64"), encoding: "base64" },
          null,
          {
            base_tree: "basetree",
            tree: [
              { path: ".mergeloop/mergeloop.yml", mode: "100644", type: "blob", sha: "blob1" },
              {
                path: ".agents/skills/mergeloop/SKILL.md",
                mode: "100644",
                type: "blob",
                sha: "blob2",
              },
              {
                path: ".agents/skills/mergepatrol/SKILL.md",
                mode: "100644",
                type: "blob",
                sha: null,
              },
            ],
          },
          // The commit's message is the PR's title, as the Rust's: nothing of its body.
          { message: "Set up MergeLoop", tree: "tree1", parents: ["base"] },
          { ref: "refs/heads/mergeloop/config", sha: "commit1" },
        ]);
        expect(bodies.at(-2)).toEqual({
          title: "Set up MergeLoop",
          body: "B",
          head: "mergeloop/config",
          base: "main",
        });
        expect(
          calls.filter((c) => c.path !== "/app").every((c) => c.token === INSTALLATION_TOKEN),
        ).toBe(true);
        expect(lines().some((l) => l.startsWith("PATCH /repos/o/r/git/refs"))).toBe(false);
      }),
  );

  it.effect("moves MergeLoop's branch, at a head it recorded, from exactly that head", () =>
    Effect.gen(function* () {
      const { ledger } = ledgerOf("mergeloop/config old");
      const { effect, lines, calls } = withFiles(
        [
          ok([pr(7, BOT)]),
          APP,
          branch("old"),
          REPO,
          ...WRITES,
          MOVED,
          branch("commit1"),
          updated(7),
          branch("commit1"),
        ],
        (f) => f.proposeFile(repo(), PROPOSAL, ledger),
      );
      expect((yield* effect).number).toBe(7);
      expect(lines().slice(-4)).toEqual([
        "POST /graphql",
        BRANCH,
        "PATCH /repos/o/r/pulls/7",
        BRANCH,
      ]);
      const move = JSON.parse(calls.find((c) => c.path === "/graphql")?.body ?? "") as {
        query: string;
        variables: unknown;
      };
      expect(move.query).toBe(Files.UPDATE_REFS);
      expect(move.variables).toEqual({
        repo: "R_501",
        updates: [
          {
            name: "refs/heads/mergeloop/config",
            beforeOid: "old",
            afterOid: "commit1",
            force: true,
          },
        ],
      });
    }),
  );

  it.effect(
    "a head GitHub vouches for but MergeLoop never recorded for this branch is not its",
    () =>
      Effect.gen(function* () {
        // A person's squash-merge of a MergeLoop PR, or MergeLoop's commit of `mergeloop/skill`.
        for (const ledger of [ledgerOf().ledger, ledgerOf("mergeloop/skill old").ledger]) {
          const { effect, lines } = withFiles([ok([]), branch("old"), APP], (f) =>
            f.proposeFile(repo(), PROPOSAL, ledger),
          );
          const e = yield* Effect.flip(effect);
          expect((e as Files.NotMergeLoops).why).toContain("MergeLoop did not make");
          expect(lines()).toEqual([OPEN_PRS, BRANCH, "GET /app"]);
        }
      }),
  );

  it.effect(
    "writes nothing to a person's branch, or one only its author field calls the bot's",
    () =>
      Effect.gen(function* () {
        for (const head of [
          branch("theirs", { author: HUMAN, committer: "ada", verified: false }),
          branch("theirs", { verified: false }),
          branch("theirs", { committer: "ada" }),
        ]) {
          // Even recorded: GitHub does not vouch for it.
          const { ledger } = ledgerOf("mergeloop/config theirs");
          const { effect, lines } = withFiles([ok([]), head], (f) =>
            f.proposeFile(repo(), PROPOSAL, ledger),
          );
          expect((yield* Effect.flip(effect)) as Files.NotMergeLoops).toMatchObject({
            _tag: "NotMergeLoops",
          });
          expect(lines().filter((l) => !l.startsWith("GET"))).toEqual([]);
        }
      }),
  );

  it.effect(
    "writes nothing while any open PR from the branch is another's, whatever its base",
    () =>
      Effect.gen(function* () {
        for (const [prs, answers] of [
          [[pr(7, HUMAN)], []],
          [[pr(7, { login: "renovate[bot]", type: "Bot" })], [APP]],
          [[pr(7, BOT), pr(8, HUMAN, "release")], [APP]],
        ] as const) {
          const { effect, lines } = withFiles([ok(prs), ...answers], (f) =>
            f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
          );
          expect(yield* Effect.flip(effect)).toMatchObject({ _tag: "NotMergeLoops" });
          expect(lines()).toEqual([OPEN_PRS, ...answers.map(() => "GET /app")]);
        }
      }),
  );

  it.effect(
    "creating the branch: made meanwhile stops it; a 422 or 403 is GitHub's refusal; a 5xx sent once",
    () =>
      Effect.gen(function* () {
        const fresh = [ok([]), [404, "", "{}"] as Scripted, REPO, ...WRITES];
        const run = (answer: Scripted) =>
          withFiles([...fresh, answer], (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger));
        const made = run([422, "", '{"message":"Reference already exists"}']);
        expect(((yield* Effect.flip(made.effect)) as Files.NotMergeLoops).why).toContain(
          "was made while MergeLoop wrote it",
        );
        for (const [status, message] of [
          [422, "Repository rule violations found"],
          [403, "Resource not accessible by integration"],
        ] as const) {
          const ruled = run([status, "", JSON.stringify({ message })]);
          expect(yield* Effect.flip(ruled.effect)).toEqual(new Files.PushRefused({ why: message }));
        }
        const down = run([502, "", '{"message":"secret upstream"}']);
        const e = yield* Effect.flip(down.effect);
        expect(e).toMatchObject({ _tag: "GitHubFailed" });
        expect(down.lines().filter((l) => l === "POST /repos/o/r/git/refs")).toHaveLength(1);
      }),
  );

  it.effect(
    "a move: moved meanwhile stops it; GitHub's refusal says so; GitHub down is no refusal",
    () =>
      Effect.gen(function* () {
        const upTo = (answer: Scripted) => [ok([]), branch("old"), APP, REPO, ...WRITES, answer];
        const run = (answers: ReadonlyArray<Scripted>) =>
          withFiles(answers, (f) =>
            f.proposeFile(repo(), PROPOSAL, ledgerOf("mergeloop/config old").ledger),
          );
        const refused: Scripted = [
          200,
          "",
          '{"errors":[{"message":"Cannot force-push to this branch"}]}',
        ];
        const moved = run([...upTo(refused), branch("someone")]);
        expect(((yield* Effect.flip(moved.effect)) as Files.NotMergeLoops).why).toContain(
          "moved while MergeLoop wrote it",
        );
        const ruled = run([...upTo(refused), branch("old")]);
        expect(yield* Effect.flip(ruled.effect)).toEqual(
          new Files.PushRefused({ why: "Cannot force-push to this branch" }),
        );
        // A 5xx after its retries: the branch unmoved, GitHub failed, and its body is no refusal.
        const down: Scripted = [502, "", '{"message":"PLANTED body"}'];
        const failed = run([...upTo(down), down, down, down, down, branch("old")]);
        const e = yield* passingTime(Effect.flip(failed.effect));
        expect(e).toMatchObject({ _tag: "GitHubFailed" });
        expect(JSON.stringify(e)).not.toContain("PLANTED");
        // An answer without the mutation's object is no move: the branch read says what it is.
        for (const answer of ['{"data":{"updateRefs":null}}', '{"data":null}', "{}"]) {
          const unmoved = run([...upTo([200, "", answer]), branch("old")]);
          expect(yield* Effect.flip(unmoved.effect), answer).toMatchObject({
            _tag: "GitHubFailed",
            reason: "update refs: the answer has no updateRefs",
          });
          const moved = run([
            ...upTo([200, "", answer]),
            branch("commit1"),
            branch("commit1"),
            created(pr(9, BOT)),
            branch("commit1"),
          ]);
          expect((yield* moved.effect).number, answer).toBe(9);
        }
        // A lost reply: the move went through.
        const lost = run([
          ...upTo(down),
          down,
          down,
          down,
          down,
          branch("commit1"),
          branch("commit1"),
          created(pr(9, BOT)),
          branch("commit1"),
        ]);
        expect((yield* passingTime(lost.effect)).number).toBe(9);
      }),
  );

  it.effect("the PR is written only while the branch holds the commit this proposal pushed", () =>
    Effect.gen(function* () {
      const before = withFiles(
        [ok([]), [404, "", "{}"], REPO, ...WRITES, created({}), branch("another"), APP],
        (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
      );
      expect(((yield* Effect.flip(before.effect)) as Files.NotMergeLoops).why).toContain(
        "another proposal",
      );
      expect(before.lines().filter((l) => l.includes("/pulls") && !l.startsWith("GET"))).toEqual(
        [],
      );
      // Overtaken after its write: it stops, and copies nothing from what it finds there.
      const after = withFiles(
        [
          ok([]),
          [404, "", "{}"],
          REPO,
          ...WRITES,
          created({}),
          branch("commit1"),
          APP,
          created(pr(9, BOT)),
          branch("later"),
        ],
        (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
      );
      expect(((yield* Effect.flip(after.effect)) as Files.NotMergeLoops).why).toContain(
        "another proposal",
      );
      expect(after.lines().filter((l) => l.startsWith("PATCH"))).toEqual([]);
    }),
  );

  it.effect("a PR closed or retargeted meanwhile is left as it is, and the proposal stops", () =>
    Effect.gen(function* () {
      for (const o of [{ state: "closed" }, { base: "release" }]) {
        const { effect } = withFiles(
          [
            ok([pr(7, BOT)]),
            APP,
            branch("old"),
            REPO,
            ...WRITES,
            MOVED,
            branch("commit1"),
            updated(7, o),
          ],
          (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf("mergeloop/config old").ledger),
        );
        expect(((yield* Effect.flip(effect)) as Files.NotMergeLoops).why).toContain(
          "closed or retargeted",
        );
      }
    }),
  );

  it.effect("MergeLoop's PR into another base is left; one into the base is opened", () =>
    Effect.gen(function* () {
      const { effect, lines } = withFiles(
        [
          ok([pr(7, BOT, "release")]),
          APP,
          branch("old"),
          REPO,
          ...WRITES,
          MOVED,
          branch("commit1"),
          created(pr(9, BOT)),
          branch("commit1"),
        ],
        (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf("mergeloop/config old").ledger),
      );
      expect((yield* effect).number).toBe(9);
      expect(lines()).not.toContain("PATCH /repos/o/r/pulls/7");
    }),
  );

  it.effect("a PR GitHub says exists is read again, and updated only if MergeLoop's", () =>
    Effect.gen(function* () {
      const exists: Scripted = [
        422,
        "",
        '{"message":"Validation Failed","errors":[{"message":"A pull request already exists for o:mergeloop/config."}]}',
      ];
      const upTo = [
        ok([]),
        [404, "", "{}"] as Scripted,
        REPO,
        ...WRITES,
        created({}),
        branch("commit1"),
        APP,
        exists,
      ];
      const ours = withFiles([...upTo, ok([pr(5, BOT)]), updated(5), branch("commit1")], (f) =>
        f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
      );
      expect((yield* ours.effect).number).toBe(5);
      const theirs = withFiles([...upTo, ok([pr(5, HUMAN)])], (f) =>
        f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
      );
      expect(yield* Effect.flip(theirs.effect)).toMatchObject({ _tag: "NotMergeLoops" });
      const other = withFiles(
        [
          ...upTo.slice(0, -1),
          [
            422,
            "",
            '{"message":"Validation Failed","errors":[{"message":"No commits between main and mergeloop/config"}]}',
          ],
        ],
        (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
      );
      expect(yield* Effect.flip(other.effect)).toMatchObject({ _tag: "GitHubFailed" });
      expect(other.lines().at(-1)).toBe("POST /repos/o/r/pulls");
    }),
  );

  it.effect("opening the PR is sent once; a 5xx says GitHub may have done it", () =>
    Effect.gen(function* () {
      const { effect, lines } = withFiles(
        [
          ok([]),
          [404, "", "{}"],
          REPO,
          ...WRITES,
          created({}),
          branch("commit1"),
          APP,
          [502, "", ""],
        ],
        (f) => f.proposeFile(repo(), PROPOSAL, ledgerOf().ledger),
      );
      const e = yield* Effect.flip(effect);
      expect((e as { reason: string }).reason).toContain("GitHub may have done it");
      expect(lines().filter((l) => l === "POST /repos/o/r/pulls")).toHaveLength(1);
    }),
  );

  it.effect("a tree GitHub times out on goes in halves, each on the one before", () =>
    Effect.gen(function* () {
      const entries: Array<Files.TreeEntry> = [1, 2, 3].map((i) => ({
        path: `f${i}`,
        mode: "100644",
        type: "blob",
        sha: `b${i}`,
      }));
      const { http, calls } = scripted([
        [422, "", '{"message":"The request timed out, try a smaller tree"}'],
        created({ sha: "t1" }),
        created({ sha: "t2" }),
      ]);
      const tree = yield* Effect.provide(
        Effect.flatMap(Api, (api) => Files.createTree(api, repo(), "base", entries)),
        Api.layer.pipe(
          Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
          Layer.provide(http),
        ),
      );
      expect(tree).toBe("t2");
      const sent = calls.map((c) => JSON.parse(c.body) as { base_tree: string; tree: unknown[] });
      expect(sent.map((b) => [b.base_tree, b.tree.length])).toEqual([
        ["base", 3],
        ["base", 1],
        ["t1", 2],
      ]);
    }),
  );

  it.effect("the most requests a proposal makes: 13 + files + 2 × (files + removed) - 1", () =>
    Effect.gen(function* () {
      // The longest path: MergeLoop's branch, its move's reply lost, the PR's 422 read again.
      const exists: Scripted = [
        422,
        "",
        '{"errors":[{"message":"A pull request already exists for o:mergeloop/config."}]}',
      ];
      const { effect } = withFiles(
        [
          ok([]),
          branch("old"),
          APP,
          REPO,
          ...WRITES,
          [200, "", '{"errors":[{"message":"lost"}]}'],
          branch("commit1"),
          branch("commit1"),
          exists,
          ok([pr(5, BOT)]),
          updated(5),
          branch("commit1"),
        ],
        (f) =>
          countRequests(f.proposeFile(repo(), PROPOSAL, ledgerOf("mergeloop/config old").ledger)),
      );
      const [, n] = yield* effect;
      expect(n).toBe(13 + 1 + 2 * 1 - 1);
    }),
  );
});

describe("labels as the user", () => {
  const user = (answers: ReadonlyArray<Scripted>) => {
    const { http, calls } = scripted(answers);
    return {
      calls,
      run: <A, E>(f: (client: HttpClient.HttpClient) => Effect.Effect<A, E>) =>
        Effect.provide(Effect.flatMap(HttpClient.HttpClient, f), http),
    };
  };
  const token = Redacted.make("ghu_user");
  const r = Option.getOrThrow(RepoName.parse("o/r"));

  it.effect("are put on and taken off with the user's token", () =>
    Effect.gen(function* () {
      const u = user([ok([]), [404, "", "{}"]]);
      yield* u.run((c) => User.addLabels(c, token, r, 7, ["mergeloop"]));
      yield* u.run((c) => User.removeLabel(c, token, r, 7, "mergeloop:priority"));
      expect(u.calls.map((c) => `${c.token} ${c.method} ${c.path} ${c.body}`)).toEqual([
        'ghu_user POST /repos/o/r/issues/7/labels {"labels":["mergeloop"]}',
        "ghu_user DELETE /repos/o/r/issues/7/labels/mergeloop%3Apriority ",
      ]);
    }),
  );

  it.effect("a refusal is the user's: 403 forbidden, 401 revoked, a 5xx sent once", () =>
    Effect.gen(function* () {
      const forbidden = user([[403, "", '{"message":"Must have triage access"}']]);
      expect(
        yield* Effect.flip(forbidden.run((c) => User.addLabels(c, token, r, 7, ["m"]))),
      ).toMatchObject({ _tag: "GitHubForbidden", status: 403 });
      const revoked = user([[401, "", "{}"]]);
      expect(
        yield* Effect.flip(revoked.run((c) => User.removeLabel(c, token, r, 7, "m"))),
      ).toMatchObject({ _tag: "GitHubRevoked" });
      const down = user([[502, "", ""]]);
      expect(
        yield* Effect.flip(down.run((c) => User.addLabels(c, token, r, 7, ["m"]))),
      ).toMatchObject({ _tag: "GitHubFailed" });
      expect(down.calls).toHaveLength(1);
    }),
  );

  it.effect("a repo GitHub cannot have is asked nothing", () =>
    Effect.gen(function* () {
      const { http, calls } = answeredBy(() => [200, "", "[]"]);
      const bad = Option.getOrThrow(RepoName.parse("o/.."));
      const e = yield* Effect.flip(
        Effect.provide(
          Effect.flatMap(HttpClient.HttpClient, (c) => User.addLabels(c, token, bad, 7, ["m"])),
          http,
        ),
      );
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(calls).toHaveLength(0);
    }),
  );
});
