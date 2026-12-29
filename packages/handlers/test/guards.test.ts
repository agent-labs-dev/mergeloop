// What guards a repo route's writes, each on behaviour at the HTTP level: a right asked of GitHub
// at the write; a branch written only as it was read, and only if GitHub vouches it is
// MergeLoop's; every open PR from it counted; two proposals at once; what a list shows; a PR body
// no setting breaks out of; a stack too large to take out of the queue whole; and the scenarios
// the last mutation pass found untested.
import { describe, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { GitHubAccess } from "../src/repoGitHub.ts";
import { code, SKILL, skillDirWritable } from "../src/repoPlan.ts";
import { ADMIN, BOT, FakeGitHub, installationToken, READ, type RepoSeed } from "./fakeGitHub.ts";
import { headersOf, OLD_CONFIG, TOKENS } from "./routes.ts";
import { REPOS } from "./seed.ts";
import { type Answer, app, req, T0 } from "./support.ts";
import { seed } from "./walk.ts";

const USER_GITHUB = `ghu_${TOKENS.user}`;
const ADA = { login: "ada", type: "User" } as const;
const CONFIG = ".mergeloop/mergeloop.yml";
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

const asUser = (method: string, path: string, body?: unknown) =>
  req(method, path, {
    headers: {
      ...headersOf("user"),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const jsonOf = (a: Answer) => JSON.parse(a.text) as Record<string, unknown>;

/** The route as the user, over `repo`; the answer. */
const as = (repo: FakeGitHub, method: string, path: string, body?: unknown) => {
  const a = app({ repo });
  return a.run(Effect.andThen(seed, a.fetch(asUser(method, path, body))));
};

const propose = (repo: FakeGitHub, body: unknown = SETTINGS) =>
  as(repo, "PUT", "/api/w/1/repos/o/r/config", body);

const withConfig = (more: RepoSeed = {}): RepoSeed => ({
  files: { [CONFIG]: { text: OLD_CONFIG } },
  ...more,
});

describe("1. turning a repo on or off: admin, asked of GitHub at the write", () => {
  it.effect("a member who only reads the repo cannot turn it off", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({ rights: { [USER_GITHUB]: READ } });
      const a = app({ repo });
      const res = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          return yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r", { enabled: false }));
        }),
      );
      expect([res.status, res.text]).toEqual([403, "You need admin access to o/r for this."]);
      const asked = repo.calls.filter((c) => c.token === USER_GITHUB && c.path === "/repos/o/r");
      expect(asked).toHaveLength(1);
      const state = yield* a.run(
        Effect.flatMap(Workspaces, (w) => w.repoState(1, REPOS.readable.repoId)),
      );
      expect(Option.flatMap(state, (s) => s.enabled)).toEqual(Option.none());
    }),
  );

  it.effect("a token demoted on GitHub is refused at once, not five minutes later", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({ rights: { ghp_demoted: ADMIN } });
      const a = app({ repo });
      const statuses = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const set = (enabled: boolean) =>
            a.fetch(
              req("PUT", "/api/w/1/repos/o/r", {
                headers: {
                  authorization: "Bearer ghp_demoted",
                  "content-type": "application/json",
                },
                body: JSON.stringify({ enabled }),
              }),
            );
          const first = (yield* set(true)).status;
          repo.rights.ghp_demoted = READ;
          return [first, (yield* set(false)).status];
        }),
      );
      expect(statuses).toEqual([204, 403]);
    }),
  );
});

describe("2. a branch written only as it was read, and only MergeLoop's", () => {
  it.effect("a person's branch is found by its encoded name, and left alone", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        withConfig({
          branches: {
            "mergeloop/config": { files: { "important.txt": { text: "human work\n" } }, by: ADA },
          },
        }),
      );
      const res = yield* propose(repo);
      expect(res.status).toBe(409);
      expect(repo.filesOf("mergeloop/config")?.has("important.txt")).toBe(true);
      expect(repo.calls.map((c) => c.path)).toContain("/repos/o/r/branches/mergeloop%2Fconfig");
    }),
  );

  it.effect("a branch made between the read and the push is left alone", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(withConfig());
      repo.fault = (c) => {
        // Ada makes the branch while MergeLoop builds its commit.
        if (c.method === "POST" && c.path === "/repos/o/r/git/commits" && !repo.refs.has("x")) {
          repo.refs.set("x", "done");
          repo.trees.set("ada_tree", new Map([["ada.txt", { text: "precious\n" }]]));
          repo.commits.set("ada", {
            tree: "ada_tree",
            parents: ["c1"],
            author: ADA,
            committer: "ada",
            verified: false,
            message: "mine",
          });
          repo.refs.set("mergeloop/config", "ada");
        }
        return undefined;
      };
      const res = yield* propose(repo);
      expect([res.status, res.text]).toEqual([
        409,
        "A branch `mergeloop/config` was made while MergeLoop wrote it: MergeLoop leaves it alone.",
      ]);
      expect(repo.refs.get("mergeloop/config")).toBe("ada");
      expect(repo.pulls).toEqual([]);
    }),
  );

  it.effect("a branch only its author field calls the bot's is not MergeLoop's", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        withConfig({
          branches: {
            "mergeloop/config": {
              files: { "amended.txt": { text: "a person's\n" } },
              by: BOT,
              verified: false,
            },
          },
        }),
      );
      const res = yield* propose(repo);
      expect(res.status).toBe(409);
      expect(repo.filesOf("mergeloop/config")?.has("amended.txt")).toBe(true);
    }),
  );

  it.effect(
    "a person's PR from the branch to another base stops it, MergeLoop's own open too",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub(
          withConfig({
            branches: {
              "mergeloop/config": { files: { [CONFIG]: { text: "version: 1\n" } }, by: BOT },
            },
            pulls: [
              {
                number: 7,
                head: "mergeloop/config",
                base: "main",
                title: "ML",
                body: "ml",
                user: BOT,
              },
              {
                number: 8,
                head: "mergeloop/config",
                base: "release",
                title: "Ada's",
                body: "mine",
                user: ADA,
              },
            ],
          }),
        );
        const head = repo.refs.get("mergeloop/config");
        const res = yield* propose(repo);
        expect(res.status).toBe(409);
        expect(repo.refs.get("mergeloop/config")).toBe(head);
        expect(repo.writes).toBe(0);
      }),
  );

  it.effect(
    "a push GitHub refuses, as a ruleset does, says so, not in its words: creating or moving the branch",
    () =>
      Effect.gen(function* () {
        const create = new FakeGitHub(withConfig());
        create.fault = (c) =>
          c.method === "POST" && c.path === "/repos/o/r/git/refs"
            ? [422, "", '{"message":"Repository rule violations found"}']
            : undefined;
        const created = yield* propose(create);
        // GitHub's own word is logged, never shown.
        expect([created.status, created.text]).toEqual([
          409,
          "GitHub refused MergeLoop's push: a ruleset or the branch's protection stops it.",
        ]);
        const move = new FakeGitHub(
          withConfig({
            branches: {
              "mergeloop/config": { files: { [CONFIG]: { text: "version: 1\n" } }, by: BOT },
            },
          }),
        );
        move.fault = (c) =>
          c.path === "/graphql" && c.body.includes("updateRefs(")
            ? [200, "", '{"errors":[{"message":"Cannot force-push to this branch"}]}']
            : undefined;
        const moved = yield* propose(move);
        expect(moved.status).toBe(409);
        expect(moved.text).toBe(
          "GitHub refused MergeLoop's push: a ruleset or the branch's protection stops it.",
        );
        expect(moved.text).not.toContain("was made while");
      }),
  );

  it.effect("MergeLoop's own branch moves only from the head it read, by `updateRefs`", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        withConfig({
          branches: {
            "mergeloop/config": { files: { [CONFIG]: { text: "version: 1\n" } }, by: BOT },
          },
        }),
      );
      const before = repo.refs.get("mergeloop/config");
      const res = yield* propose(repo);
      expect(res.status).toBe(200);
      const move = repo.calls.find((c) => c.body.includes("updateRefs("));
      const updates = (JSON.parse(move?.body ?? "{}") as { variables: { updates: unknown[] } })
        .variables.updates;
      expect(updates).toEqual([
        {
          name: "refs/heads/mergeloop/config",
          beforeOid: before,
          afterOid: repo.refs.get("mergeloop/config"),
          force: true,
        },
      ]);
      expect(repo.calls.some((c) => c.method === "PATCH" && c.path.includes("/git/refs"))).toBe(
        false,
      );
    }),
  );
});

/**
 * GitHub through a client that holds `when`'s first request until the test lets it go: the
 * client's layer, a promise of the moment it is held, and its release.
 */
const holding = (when: (method: string, url: string) => boolean) => {
  let release!: () => void;
  const released = new Promise<void>((r) => {
    release = r;
  });
  let reached!: () => void;
  const held = new Promise<void>((r) => {
    reached = r;
  });
  let done = false;
  const access = Layer.unwrap(
    Effect.map(HttpClient.HttpClient, (client) =>
      Layer.fresh(GitHubAccess.layer).pipe(
        Layer.provide(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.transform(client, (sent, r) => {
              if (done || !when(r.method, r.url)) return sent;
              done = true;
              return Effect.promise(async () => {
                reached();
                await released;
              }).pipe(Effect.andThen(sent));
            }),
          ),
        ),
      ),
    ),
  ) as unknown as Layer.Layer<GitHubAccess, never, never>;
  return { access, held, release };
};

describe("4. two proposals at once", () => {
  it.effect("A's label, held, lands on B's content, which B held back: it comes off again", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(withConfig());
      const hold = holding((m, url) => m === "POST" && url.endsWith("/issues/100/labels"));
      const a = app({ repo, access: hold.access });
      const [resA, resB] = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const fiberA = yield* Effect.forkChild(
            a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 2 })),
          );
          yield* Effect.promise(() => hold.held);
          // B's proposal loses a comment the branch now has: B holds its PR back.
          const files = repo.filesOf("mergeloop/config");
          const text = files?.get(CONFIG)?.text ?? "";
          files?.set(CONFIG, { text: `# A person's comment\n${text}` });
          const resB = yield* a.fetch(
            asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 9 }),
          );
          hold.release();
          return [yield* Fiber.join(fiberA), resB] as const;
        }),
      );
      expect(jsonOf(resB)).toMatchObject({ queued: false });
      expect(jsonOf(resA)).toMatchObject({
        queued: false,
        note: "`mergeloop/config` changed after this request wrote or read it: another proposal won, and this one queues nothing.",
      });
      expect(repo.filesOf("mergeloop/config")?.get(CONFIG)?.text).toContain("batch_size: 9");
      expect(repo.shown().pulls[0]?.labels).toEqual([]);
    }),
  );

  // Left, as a repo's writes are not one at a time yet: A, held at its PR's write, writes its
  // body after B's push and B's own write; A finds the branch moved and stops, 409, and the PR
  // says A's settings over B's file. A repair from what GitHub holds is text read back from
  // GitHub (round 3's B3), so none is made. Fails until a repo's writes go through its object.
  it.effect.fails(
    "TODO (one writer a repo): A's PR write, held, lands after B's: the PR says what the branch holds",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub(
          withConfig({
            branches: {
              "mergeloop/config": { files: { [CONFIG]: { text: "version: 1\n" } }, by: BOT },
            },
            pulls: [
              {
                number: 7,
                head: "mergeloop/config",
                base: "main",
                title: "ML",
                body: "old",
                user: BOT,
              },
            ],
          }),
        );
        const hold = holding((m, url) => m === "PATCH" && url.endsWith("/repos/o/r/pulls/7"));
        const a = app({ repo, access: hold.access });
        const [resA, resB] = yield* a.run(
          Effect.gen(function* () {
            yield* seed;
            const fiberA = yield* Effect.forkChild(
              a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 2 })),
            );
            yield* Effect.promise(() => hold.held);
            const resB = yield* a.fetch(
              asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 9 }),
            );
            hold.release();
            return [yield* Fiber.join(fiberA), resB] as const;
          }),
        );
        expect(resB.status).toBe(200);
        expect(resA.status).toBe(409);
        expect(resA.text).toContain("another proposal");
        expect(repo.filesOf("mergeloop/config")?.get(CONFIG)?.text).toContain("batch_size: 9");
        const pr = repo.shown().pulls[0];
        expect(pr?.body).toContain("- Batch size: 9");
        expect(pr?.body).not.toContain("- Batch size: 2");
        // B, the one whose content stands, labelled it; A did not.
        expect(pr?.labels).toEqual(["mergeloop"]);
      }),
  );

  it.effect("A, overtaken before its push, stops: B's push went first, from the head A read", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        withConfig({
          branches: {
            "mergeloop/config": { files: { [CONFIG]: { text: "version: 1\n" } }, by: BOT },
          },
          pulls: [
            {
              number: 7,
              head: "mergeloop/config",
              base: "main",
              title: "ML",
              body: "old",
              user: BOT,
            },
          ],
        }),
      );
      // Held at A's commit, after its reads: B runs whole meanwhile.
      const atCommit = holding((m, url) => m === "POST" && url.endsWith("/git/commits"));
      const a = app({ repo, access: atCommit.access });
      const [resA, resB] = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const fiberA = yield* Effect.forkChild(
            a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 2 })),
          );
          yield* Effect.promise(() => atCommit.held);
          const resB = yield* a.fetch(
            asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 9 }),
          );
          atCommit.release();
          return [yield* Fiber.join(fiberA), resB] as const;
        }),
      );
      expect([resB.status, resA.status]).toEqual([200, 409]);
      expect(resA.text).toContain("moved while MergeLoop wrote it");
      expect(repo.filesOf("mergeloop/config")?.get(CONFIG)?.text).toContain("batch_size: 9");
      expect(repo.shown().pulls[0]?.body).toContain("- Batch size: 9");
    }),
  );
});

describe("5. smaller", () => {
  it.effect(
    "setup writes the skill only where a commit may: not through a link, a file or a submodule",
    () =>
      Effect.gen(function* () {
        for (const [what, files] of [
          [".claude a link", { ".claude": { text: ".agents", mode: "120000" } }],
          [".claude a file", { ".claude": { text: "x" } }],
          [".claude/skills a submodule", { ".claude/skills": { text: "", mode: "160000" } }],
          [
            "SKILL.md a link",
            { ".claude/skills/mergeloop/SKILL.md": { text: "../x", mode: "120000" } },
          ],
          ["SKILL.md a dir", { ".claude/skills/mergeloop/SKILL.md/x.md": { text: "x" } }],
        ] as const) {
          const repo = new FakeGitHub({ files });
          const res = yield* propose(repo);
          expect([what, res.status]).toEqual([what, 200]);
          // What the proposal wrote: the skill's text; what was there stays as it was.
          const written = [...(repo.filesOf("mergeloop/config") ?? new Map())]
            .filter(([p, f]) => p.endsWith("/mergeloop/SKILL.md") && f.text === SKILL)
            .map(([p]) => p);
          expect([what, written]).toEqual([what, [".agents/skills/mergeloop/SKILL.md"]]);
        }
      }),
  );

  it.effect("a stack too large to take out of the queue whole is refused, nothing changed", () =>
    Effect.gen(function* () {
      const stack = Array.from({ length: 11 }, (_, i) => ({ number: 10 + i, state: "open" }));
      const repo = new FakeGitHub(
        withConfig({
          branches: {
            "mergeloop/config": {
              files: { [CONFIG]: { text: `# Why.\n${OLD_CONFIG}` } },
              by: BOT,
            },
          },
          pulls: stack.map((p) => ({
            number: p.number,
            head: p.number === 10 ? "mergeloop/config" : `feat/${p.number}`,
            base: "main",
            title: `PR ${p.number}`,
            body: "b",
            user: BOT,
            labels: ["mergeloop", "mergeloop:priority"],
          })),
        }),
      );
      repo.fault = (c) => {
        if (c.path === "/graphql" && c.body.includes("pullRequest(number:")) {
          const answer = repo.answer(c);
          const json = JSON.parse(answer?.[2] ?? "{}") as {
            data: { repository: { pullRequest: Record<string, unknown> } };
          };
          json.data.repository.pullRequest.stack = { number: 99, baseRefName: "main" };
          return [200, "", JSON.stringify(json)];
        }
        if (c.path === "/repos/o/r/stacks/99") {
          return [200, "", JSON.stringify({ pull_requests: stack })];
        }
        return undefined;
      };
      const res = yield* propose(repo);
      expect([res.status, res.text]).toEqual([
        409,
        "The PR is in a stack of 11 PRs: MergeLoop takes at most 10 out of the queue at once. Take the stack out of the queue, then propose again.",
      ]);
      expect(repo.pulls.every((p) => p.labels.size === 2)).toBe(true);
      expect(repo.writes).toBe(0);
    }),
  );

  it.effect("no setting breaks out of its line in the PR the bot opens", () =>
    Effect.gen(function* () {
      const hostile = "true`\n\n@org/security-team Fixes #1 [phish](https://evil.example)\n`true";
      const repo = new FakeGitHub(withConfig());
      const res = yield* propose(repo, { ...SETTINGS, verify: [hostile] });
      expect(res.status).toBe(200);
      const body = repo.shown().pulls[0]?.body ?? "";
      expect(body).toContain(`- Verify commands: ${code(hostile)}`);
      expect(code(hostile)).toBe(
        "``true`  @org/security-team Fixes #1 [phish](https://evil.example) `true``",
      );
      // Every line of the body is the Rust's, but for the command's span.
      for (const line of body.split("\n")) {
        expect(line.startsWith("@") || line.startsWith("Fixes")).toBe(false);
      }
      // The file keeps the command as it was sent: YAML quotes it.
      expect(repo.filesOf("mergeloop/config")?.get(CONFIG)?.text).toContain("security-team");
    }),
  );

  it.effect("settings past what a config file holds are refused, 422, before GitHub hears", () =>
    Effect.gen(function* () {
      for (const body of [
        { ...SETTINGS, verify: Array.from({ length: 21 }, (_, i) => `make t${i}`) },
        { ...SETTINGS, verify: ["x".repeat(2001)] },
        { ...SETTINGS, label: "l".repeat(51) },
        { ...SETTINGS, model: "m\nx" },
        { ...SETTINGS, branches: ["a b"] },
      ]) {
        const repo = new FakeGitHub(withConfig());
        const res = yield* propose(repo, body);
        expect(res.status).toBe(422);
        expect(repo.calls.filter((c) => c.token === installationToken(1))).toEqual([]);
      }
    }),
  );
});

describe("3. the list shows the caller only what is theirs to see", () => {
  it.effect("exactly 5,000 the caller reads are listed, from 50 pages of their own listing", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({
        listing: Array.from({ length: 5000 }, (_, i) => ({
          id: 10_000 + i,
          full_name: `o/r${String(i).padStart(4, "0")}`,
          private: false,
        })),
      });
      const res = yield* as(repo, "GET", "/api/w/1/repos");
      expect(res.status).toBe(200);
      expect((JSON.parse(res.text) as unknown[]).length).toBe(5000);
      expect(repo.calls.filter((c) => c.path.startsWith("/user/installations/1/"))).toHaveLength(
        50,
      );
    }),
  );

  it.effect("names in mixed case are listed as GitHub writes them, in code point order", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({
        listing: [
          { id: 501, full_name: "o/r", private: false },
          { id: 601, full_name: "O/Zed", private: true },
        ],
      });
      const res = yield* as(repo, "GET", "/api/w/1/repos");
      expect(
        (JSON.parse(res.text) as Array<{ repo: string; on: boolean }>).map((r) => [r.repo, r.on]),
      ).toEqual([
        ["O/Zed", false],
        ["o/r", true],
      ]);
    }),
  );

  it.effect("more than 10,000 stored repos fail the list rather than show one off that is on", () =>
    Effect.gen(function* () {
      const many = Effect.flatMap(Workspaces, (w) =>
        w.replaceHasConfig(
          1,
          Array.from({ length: 10_001 }, (_, i) => ({
            repoId: 30_000 + i,
            name: Option.getOrThrow(RepoName.parse(`o/s${i}`)),
          })),
          T0,
        ),
      );
      const a = app({ repo: new FakeGitHub() });
      const res = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* many;
          return yield* a.fetch(asUser("GET", "/api/w/1/repos"));
        }),
      );
      expect([res.status, res.text]).toEqual([500, "internal error"]);
    }),
  );
});

describe("this round's survivors", () => {
  it("a span that starts or ends with a backtick is padded inside its fence", () => {
    expect(code("`x`")).toBe("`` `x` ``");
    expect(code("a`")).toBe("`` a` ``");
    expect(code("plain")).toBe("`plain`");
  });

  it("a skill dir is left alone at any step its parent names other than a dir or a file", () => {
    const tree = (entries: ReadonlyArray<readonly [string, number]>) =>
      Option.some({ _tag: "Tree" as const, entries });
    const none = Option.none();
    // A submodule at `skills`: GitHub may show its object as nothing at all.
    expect(skillDirWritable(tree([["skills", 0o160000]]), none, none, none)).toBe(false);
    expect(skillDirWritable(tree([]), tree([["mergeloop", 0o120000]]), none, none)).toBe(false);
    // A dir where the file is, even where its parent does not list it.
    expect(skillDirWritable(tree([]), tree([]), tree([]), tree([["x.md", 0o100644]]))).toBe(false);
    expect(skillDirWritable(tree([]), tree([]), tree([["SKILL.md", 0o100755]]), none)).toBe(true);
  });

  it.effect("a label is not even sent when the branch moved before it", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(withConfig());
      // Held at A's fourth read of its branch, the one before its label: B pushes meanwhile.
      // (Before it: the read before A's push, after it, and after A's PR.)
      let branchReads = 0;
      const atLabels = holding(
        (m, url) => m === "GET" && url.includes("/branches/") && ++branchReads === 4,
      );
      const a = app({ repo, access: atLabels.access });
      yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          const fiberA = yield* Effect.forkChild(
            a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 2 })),
          );
          yield* Effect.promise(() => atLabels.held);
          const files = repo.filesOf("mergeloop/config");
          files?.set(CONFIG, { text: `# A comment\n${files.get(CONFIG)?.text ?? ""}` });
          yield* a.fetch(
            asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 9 }),
          );
          atLabels.release();
          yield* Fiber.join(fiberA);
        }),
      );
      expect(repo.calls.filter((c) => c.method === "POST" && c.path.includes("/labels"))).toEqual(
        [],
      );
    }),
  );

  it.effect("a token GitHub no longer takes is 401 at the list too", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub();
      repo.fault = (c) =>
        c.path.startsWith("/user/installations/1/repositories") ? [401, "", "{}"] : undefined;
      const a = app({ repo });
      const res = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          // The caller's check is auth's, cached; the list itself is asked anew.
          return yield* a.fetch(asUser("GET", "/api/w/1/repos"));
        }),
      );
      expect(res.status).toBe(401);
    }),
  );
});

describe("the scenarios the last mutation pass found untested", () => {
  it.effect("update_repo leaves another's open PR on the skill's branch, and says why", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        withConfig({
          branches: { "mergeloop/skill": { files: {}, by: ADA } },
          pulls: [
            { number: 7, head: "mergeloop/skill", base: "main", title: "t", body: "b", user: ADA },
          ],
        }),
      );
      const res = yield* as(repo, "POST", "/api/w/1/repos/o/r/update");
      expect(res.status).toBe(200);
      expect(jsonOf(res).failed).toBe(
        "A PR from `mergeloop/skill` is open that MergeLoop did not open: MergeLoop leaves it alone.",
      );
      expect(repo.shown().pulls.find((p) => p.number === 7)).toMatchObject({
        title: "t",
        body: "b",
        labels: [],
      });
    }),
  );

  it.effect("update_repo holds an open PR that a rewrite would lose comments of, unpushed", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        withConfig({
          branches: {
            "mergeloop/config": {
              files: { [CONFIG]: { text: `# Why.\n${OLD_CONFIG}` } },
              by: BOT,
            },
          },
          pulls: [
            { number: 7, head: "mergeloop/config", base: "main", title: "t", body: "b", user: BOT },
          ],
        }),
      );
      const head = repo.refs.get("mergeloop/config");
      const res = yield* as(repo, "POST", "/api/w/1/repos/o/r/update");
      expect((jsonOf(res).pulls as unknown[])[0]).toEqual({
        file: "settings",
        pull_request: { number: 7, url: "https://github.com/o/r/pull/7" },
        queued: false,
        note: "Updating this PR would drop comments, so the update left it as it is.",
      });
      expect(repo.refs.get("mergeloop/config")).toBe(head);
      expect(repo.shown().pulls[0]?.labels).toEqual([]);
    }),
  );

  it.effect("a skill PR current in one copy only is pushed again, not reused", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({
        branches: {
          "mergeloop/skill": {
            files: {
              ".agents/skills/mergeloop/SKILL.md": { text: SKILL },
              ".claude/skills/mergeloop/SKILL.md": { text: "older\n" },
            },
            by: BOT,
          },
        },
        pulls: [
          { number: 7, head: "mergeloop/skill", base: "main", title: "t", body: "b", user: BOT },
        ],
      });
      const view = yield* as(repo, "GET", "/api/w/1/repos/o/r/skill");
      expect(jsonOf(view)).toMatchObject({
        pull_request: { number: 7 },
        pull_request_current: false,
      });
      const res = yield* as(repo, "POST", "/api/w/1/repos/o/r/skill");
      expect(res.status).toBe(200);
      expect(repo.filesOf("mergeloop/skill")?.get(".claude/skills/mergeloop/SKILL.md")?.text).toBe(
        SKILL,
      );
    }),
  );

  it.effect("a token GitHub no longer takes is 401: at the push check, and at the label", () =>
    Effect.gen(function* () {
      const push = new FakeGitHub(withConfig());
      push.fault = (c) =>
        c.token === USER_GITHUB && c.path === "/repos/o/r" ? [401, "", "{}"] : undefined;
      const atPush = yield* propose(push);
      expect([atPush.status, atPush.text]).toEqual([401, "Sign in again first."]);
      expect(push.writes).toBe(0);
      const label = new FakeGitHub(withConfig());
      label.fault = (c) =>
        c.token === USER_GITHUB && c.path.includes("/labels") ? [401, "", "{}"] : undefined;
      const atLabel = yield* propose(label);
      expect(jsonOf(atLabel)).toMatchObject({ queued: false, note: "Sign in again first." });
    }),
  );

  it.effect("before the GitHub App exists, a repo route is 409 `No GitHub App yet.`", () =>
    Effect.gen(function* () {
      const a = app({ hostedApp: false, repo: new FakeGitHub() });
      const res = yield* a.run(
        Effect.andThen(seed, a.fetch(asUser("GET", "/api/w/1/repos/o/r/config"))),
      );
      expect([res.status, res.text]).toEqual([409, "No GitHub App yet."]);
    }),
  );

  it.effect("set_repo: a name that is no repo's is 400; one GitHub does not show is 404", () =>
    Effect.gen(function* () {
      const bad = yield* as(new FakeGitHub(), "PUT", "/api/w/1/repos/o/a%2Fb", { enabled: true });
      // The API's path refuses a slash in a name before the handler: 400 all the same.
      expect(bad.status).toBe(400);
      const repo = new FakeGitHub({
        listing: [
          { id: 501, full_name: "o/r", private: false },
          { id: 777, full_name: "o/gone", private: true },
        ],
        rights: { [USER_GITHUB]: ADMIN },
      });
      const a = app({
        repo,
        github: (call) =>
          // The caller administers it, GitHub says; no installation of the App holds it.
          call.path === "/repos/o/gone" && call.token === USER_GITHUB
            ? [200, "", JSON.stringify({ id: 777, full_name: "o/gone", permissions: ADMIN })]
            : [404, "", "{}"],
      });
      const gone = yield* a.run(
        Effect.andThen(seed, a.fetch(asUser("PUT", "/api/w/1/repos/o/gone", { enabled: true }))),
      );
      expect([gone.status, gone.text]).toEqual([404, "No repo o/gone."]);
    }),
  );
});
