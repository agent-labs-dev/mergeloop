// `GitData`: the Git Data API and the ref and title writes that publishing needs, from
// `crates/github/src/repo.rs` (`create_blob`, `create_tree`, `create_commit_of`, `create_ref`,
// `delete_ref`, `update_branches`, `force_update_branch`, `set_title`). The Rust's own tests of
// them are ported by name; the rest is each call's contract: its request, which statuses are
// values, and whether a failed attempt is sent again.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { Tokens } from "../src/auth/Tokens.ts";
import { GitData, type GitTreeEntry } from "../src/GitData.ts";
import { INSTALLATION_TOKEN, repo, type Scripted, scripted } from "./support/fake.ts";

const run = <A, E>(
  responses: ReadonlyArray<Scripted>,
  f: (g: GitData["Service"]) => Effect.Effect<A, E>,
) => {
  const { http, calls } = scripted(responses);
  const layer = GitData.layer.pipe(
    Layer.provide(Tokens.layerFixed(1, INSTALLATION_TOKEN)),
    Layer.provide(http),
  );
  return {
    calls,
    lines: () => calls.map((c) => `${c.method} ${c.path}`),
    body: (i: number) => JSON.parse(calls[i]?.body ?? "null") as unknown,
    effect: Effect.provide(GitData.use(f), layer),
  };
};

/** Runs `effect` to its end, letting the transport's retry waits pass. */
const passingTime = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.exit(effect));
    for (let i = 0; i < 40; i++) {
      yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

/** What a failure says, for the log. */
const reason = (e: unknown): string => (e as { reason?: string }).reason ?? String(e);

const SHA = {
  a0: "a".repeat(40),
  a1: "1".repeat(40),
  b0: "b".repeat(40),
  b1: "2".repeat(40),
  zero: "0".repeat(40),
};

const blob = (path: string): GitTreeEntry => ({ path, mode: "100644", type: "blob", sha: path });

describe("GitData: blobs", () => {
  it.effect("a blob is its bytes, base64, as the Rust sends them", () =>
    Effect.gen(function* () {
      const bytes = new Uint8Array([0, 255, 10, 0xc3, 0x28]);
      const t = run([[201, "", '{"sha":"b1"}']], (g) => g.createBlob(repo(), bytes));
      expect(yield* t.effect).toBe("b1");
      expect(t.lines()).toEqual(["POST /repos/o/r/git/blobs"]);
      expect(t.body(0)).toEqual({ content: "AP8Kwyg=", encoding: "base64" });
    }),
  );

  it.effect("a blob is retried: a repeat makes the same one", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [502, "", "{}"],
          [201, "", '{"sha":"b1"}'],
        ],
        (g) => g.createBlob(repo(), new Uint8Array([1])),
      );
      const exit = yield* passingTime(t.effect);
      expect(exit._tag).toBe("Success");
      expect(t.lines()).toEqual(["POST /repos/o/r/git/blobs", "POST /repos/o/r/git/blobs"]);
    }),
  );

  it.effect("an answer without a sha fails, naming what was missing", () =>
    Effect.gen(function* () {
      const t = run([[201, "", '{"url":"x"}']], (g) => g.createBlob(repo(), new Uint8Array([1])));
      const e = yield* Effect.flip(t.effect);
      expect(e._tag).toBe("GitHubFailed");
      expect(reason(e)).toContain("blob sha");
    }),
  );
});

describe("GitData: trees", () => {
  // `a_tree_with_no_changes_is_its_base`
  it.effect("aTreeWithNoChangesIsItsBase", () =>
    Effect.gen(function* () {
      const t = run([], (g) => g.createTree(repo(), "base", []));
      expect(yield* t.effect).toBe("base");
      expect(t.lines()).toEqual([]);
    }),
  );

  // `a_tree_github_times_out_on_is_built_in_halves`
  it.effect("aTreeGithubTimesOutOnIsBuiltInHalves", () =>
    Effect.gen(function* () {
      const timeout =
        '{"message":"Sorry, your request timed out.  It\'s likely that your input was too large to process.","status":"422"}';
      const t = run(
        [
          [422, "", timeout],
          [201, "", '{"sha":"half1"}'],
          [201, "", '{"sha":"whole"}'],
        ],
        (g) => g.createTree(repo(), "base", [blob("a"), blob("b")]),
      );
      expect(yield* t.effect).toBe("whole");
      expect(t.calls.length).toBe(3);
      expect(t.body(1)).toEqual({ base_tree: "base", tree: [blob("a")] });
      expect(t.body(2)).toEqual({ base_tree: "half1", tree: [blob("b")] });
    }),
  );

  // `a_tree_rejected_for_another_reason_is_not_split`
  it.effect("aTreeRejectedForAnotherReasonIsNotSplit", () =>
    Effect.gen(function* () {
      const invalid = '{"message":"Invalid tree info","status":"422"}';
      const t = run([[422, "", invalid]], (g) =>
        g.createTree(repo(), "base", [blob("a"), blob("b")]),
      );
      expect((yield* Effect.flip(t.effect))._tag).toBe("GitHubFailed");
      expect(t.calls.length).toBe(1);
    }),
  );

  it.effect("a single entry GitHub times out on is a failure, not split", () =>
    Effect.gen(function* () {
      const timeout = '{"message":"Sorry, your request timed out.","status":"422"}';
      const t = run([[422, "", timeout]], (g) => g.createTree(repo(), "base", [blob("a")]));
      expect((yield* Effect.flip(t.effect))._tag).toBe("GitHubFailed");
      expect(t.calls.length).toBe(1);
    }),
  );

  it.effect("a tree is sent again after a 5xx: a repeat makes the same tree", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [502, "", "{}"],
          [201, "", '{"sha":"t1"}'],
        ],
        (g) => g.createTree(repo(), "base", [blob("a")]),
      );
      expect((yield* passingTime(t.effect))._tag).toBe("Success");
      expect(t.calls.length).toBe(2);
    }),
  );

  it.effect("a gitlink, a symlink, an executable and a deletion go as GitHub takes them", () =>
    Effect.gen(function* () {
      const entries: Array<GitTreeEntry> = [
        { path: "vendor/lib", mode: "160000", type: "commit", sha: "c0ffee" },
        { path: "link", mode: "120000", type: "blob", sha: "l1" },
        { path: "run.sh", mode: "100755", type: "blob", sha: "x1" },
        { path: "gone.txt", mode: "100644", type: "blob", sha: null },
      ];
      const t = run([[201, "", '{"sha":"t1"}']], (g) => g.createTree(repo(), "base", entries));
      expect(yield* t.effect).toBe("t1");
      expect(t.body(0)).toEqual({ base_tree: "base", tree: entries });
    }),
  );
});

describe("GitData: commits", () => {
  it.effect("a commit names its tree and its parents, the first parent first, and no author", () =>
    Effect.gen(function* () {
      const t = run([[201, "", '{"sha":"c1"}']], (g) =>
        g.createCommit(repo(), "Merge main\n\nbody", "t1", ["head", "base"]),
      );
      expect(yield* t.effect).toBe("c1");
      expect(t.lines()).toEqual(["POST /repos/o/r/git/commits"]);
      expect(t.body(0)).toEqual({
        message: "Merge main\n\nbody",
        tree: "t1",
        parents: ["head", "base"],
      });
    }),
  );

  it.effect("a commit is sent again after a 5xx: a repeat makes one no ref points at", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [502, "", "{}"],
          [201, "", '{"sha":"c1"}'],
        ],
        (g) => g.createCommit(repo(), "m", "t", ["p"]),
      );
      expect((yield* passingTime(t.effect))._tag).toBe("Success");
      expect(t.calls.length).toBe(2);
    }),
  );

  it.effect("a commit with no parent is refused before anything is sent", () =>
    Effect.gen(function* () {
      const t = run([], (g) => g.createCommit(repo(), "m", "t1", []));
      expect((yield* Effect.flip(t.effect))._tag).toBe("GitHubFailed");
      expect(t.lines()).toEqual([]);
    }),
  );

  it.effect("an answer without a sha fails", () =>
    Effect.gen(function* () {
      const t = run([[201, "", "[]"]], (g) => g.createCommit(repo(), "m", "t1", ["p"]));
      expect(reason(yield* Effect.flip(t.effect))).toContain("commit sha");
    }),
  );
});

describe("GitData: refs", () => {
  it.effect("a ref is created with its full name, sent once", () =>
    Effect.gen(function* () {
      const t = run([[201, "", "{}"]], (g) =>
        g.createRef(repo(), "refs/mergepatrol/publish/7", "abc"),
      );
      yield* t.effect;
      expect(t.lines()).toEqual(["POST /repos/o/r/git/refs"]);
      expect(t.body(0)).toEqual({ ref: "refs/mergepatrol/publish/7", sha: "abc" });
    }),
  );

  it.effect("a ref that fails with a 5xx is not sent again, and says GitHub may have made it", () =>
    Effect.gen(function* () {
      const t = run([[502, "", "{}"]], (g) =>
        g.createRef(repo(), "refs/mergepatrol/publish/7", "abc"),
      );
      const e = yield* Effect.flip(t.effect);
      expect(reason(e)).toContain("may have done it");
      expect(t.lines()).toEqual(["POST /repos/o/r/git/refs"]);
    }),
  );

  it.effect("a ref already there at the same commit is the one wanted", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [422, "", '{"message":"Reference already exists"}'],
          [200, "", '{"ref":"refs/mergepatrol/publish/7","object":{"sha":"abc","type":"commit"}}'],
        ],
        (g) => g.createRef(repo(), "refs/mergepatrol/publish/7", "abc"),
      );
      yield* t.effect;
      expect(t.lines()).toEqual([
        "POST /repos/o/r/git/refs",
        "GET /repos/o/r/git/ref/mergepatrol/publish/7",
      ]);
    }),
  );

  it.effect("a ref already there at another commit is a failure", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [422, "", '{"message":"Reference already exists"}'],
          [200, "", '{"ref":"refs/mergepatrol/publish/7","object":{"sha":"zzz","type":"commit"}}'],
        ],
        (g) => g.createRef(repo(), "refs/mergepatrol/publish/7", "abc"),
      );
      expect((yield* Effect.flip(t.effect))._tag).toBe("GitHubFailed");
    }),
  );

  it.effect("a 5xx that says 'already exists' is no reason to read the ref", () =>
    Effect.gen(function* () {
      const t = run([[500, "", '{"message":"Reference already exists"}']], (g) =>
        g.createRef(repo(), "refs/mergeloop/publish/7", "abc"),
      );
      expect((yield* Effect.flip(t.effect))._tag).toBe("GitHubFailed");
      expect(t.calls.length).toBe(1);
    }),
  );

  it.effect("the ref read after an 'already exists' names each segment encoded", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [422, "", '{"message":"Reference already exists"}'],
          [200, "", '{"object":{"sha":"abc"}}'],
        ],
        (g) => g.createRef(repo(), "refs/mergeloop/publish/#7", "abc"),
      );
      yield* t.effect;
      expect(t.lines()[1]).toBe("GET /repos/o/r/git/ref/mergeloop/publish/%237");
    }),
  );

  it.effect("another 422 is a failure, with no read", () =>
    Effect.gen(function* () {
      const t = run([[422, "", '{"message":"Object does not exist"}']], (g) =>
        g.createRef(repo(), "refs/mergepatrol/publish/7", "abc"),
      );
      expect((yield* Effect.flip(t.effect))._tag).toBe("GitHubFailed");
      expect(t.calls.length).toBe(1);
    }),
  );

  it.effect("a name that is not a full ref is refused before anything is sent", () =>
    Effect.gen(function* () {
      for (const name of [
        "heads/main",
        "main",
        "refs/",
        "refs/a/../b",
        "refs/a/./b",
        "refs//x",
        "refs/heads",
        "refs/x/",
      ]) {
        const c = run([], (g) => g.createRef(repo(), name, "abc"));
        expect((yield* Effect.flip(c.effect))._tag, name).toBe("GitHubFailed");
        const d = run([], (g) => g.deleteRef(repo(), name));
        expect((yield* Effect.flip(d.effect))._tag, name).toBe("GitHubFailed");
      }
    }),
  );

  it.effect("a ref is deleted by its name without `refs/`, each segment encoded", () =>
    Effect.gen(function* () {
      const t = run([[204, "", null]], (g) => g.deleteRef(repo(), "refs/mergeloop/restack-#7"));
      yield* t.effect;
      expect(t.lines()).toEqual(["DELETE /repos/o/r/git/refs/mergeloop/restack-%237"]);
    }),
  );

  it.effect("a ref already gone is deleted: 404, and a 422 that says it does not exist", () =>
    Effect.gen(function* () {
      for (const status of [404, 422]) {
        const t = run([[status, "", '{"message":"Reference does not exist"}']], (g) =>
          g.deleteRef(repo(), "refs/mergepatrol/publish/7"),
        );
        yield* t.effect;
      }
    }),
  );

  it.effect("a delete a ruleset or a protection refuses is a refusal the caller sees", () =>
    Effect.gen(function* () {
      for (const message of [
        "Repository rule violations found",
        "Cannot delete this protected branch",
        "",
      ]) {
        const t = run([[422, "", JSON.stringify({ message })]], (g) =>
          g.deleteRef(repo(), "refs/heads/main"),
        );
        expect((yield* Effect.flip(t.effect))._tag, message).toBe("GitHubFailed");
      }
    }),
  );

  it.effect("a delete is retried on a 5xx, then fails", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [500, "", "{}"],
          [204, "", null],
        ],
        (g) => g.deleteRef(repo(), "refs/mergepatrol/publish/7"),
      );
      expect((yield* passingTime(t.effect))._tag).toBe("Success");
      expect(t.calls.length).toBe(2);
      const f = run([[403, "", '{"message":"no"}']], (g) => g.deleteRef(repo(), "refs/x/y"));
      expect((yield* Effect.flip(f.effect))._tag).toBe("GitHubFailed");
    }),
  );
});

describe("GitData: moving branches", () => {
  const UPDATE_REFS = `mutation($repo: ID!, $updates: [RefUpdate!]!) {
            updateRefs(input: { repositoryId: $repo, refUpdates: $updates }) { clientMutationId }
        }`;

  it.effect("the moves go as one updateRefs, all or none, as the Rust's update_branches", () =>
    Effect.gen(function* () {
      const t = run([[200, "", '{"data":{"updateRefs":{"clientMutationId":null}}}']], (g) =>
        g.updateBranches("R_1", [
          { branch: "a", before: SHA.a0, after: SHA.a1, force: true },
          { branch: "b/c", before: SHA.b0, after: SHA.b1, force: false },
        ]),
      );
      yield* t.effect;
      expect(t.lines()).toEqual(["POST /graphql"]);
      expect(t.body(0)).toEqual({
        query: UPDATE_REFS,
        variables: {
          repo: "R_1",
          updates: [
            { name: "refs/heads/a", beforeOid: SHA.a0, afterOid: SHA.a1, force: true },
            { name: "refs/heads/b/c", beforeOid: SHA.b0, afterOid: SHA.b1, force: false },
          ],
        },
      });
    }),
  );

  it.effect("a forced move of one branch is one forced update", () =>
    Effect.gen(function* () {
      const t = run([[200, "", '{"data":{"updateRefs":{"clientMutationId":null}}}']], (g) =>
        g.forceUpdateBranch("R_1", "pr", SHA.a0, SHA.a1),
      );
      yield* t.effect;
      expect(t.body(0)).toMatchObject({
        variables: {
          repo: "R_1",
          updates: [{ name: "refs/heads/pr", beforeOid: SHA.a0, afterOid: SHA.a1, force: true }],
        },
      });
    }),
  );

  it.effect("an error in the answer fails the move: a branch not at its before", () =>
    Effect.gen(function* () {
      const answer =
        '{"data":{"updateRefs":null},"errors":[{"type":"STALE_DATA","message":"Expected branch to point to \\"old\\""}]}';
      const t = run([[200, "", answer]], (g) => g.forceUpdateBranch("R_1", "pr", SHA.a0, SHA.a1));
      const e = yield* Effect.flip(t.effect);
      expect(e._tag).toBe("GitHubFailed");
      expect(reason(e)).toContain("update refs");
    }),
  );

  it.effect("a move is made only when the answer holds the mutation's object", () =>
    Effect.gen(function* () {
      for (const answer of ['{"data":{"updateRefs":null}}', '{"data":{}}', '{"data":null}', "{}"]) {
        for (const move of [
          (g: GitData["Service"]) => g.forceUpdateBranch("R_1", "pr", SHA.a0, SHA.a1),
          (g: GitData["Service"]) =>
            g.updateBranches("R_1", [
              { branch: "pr", before: SHA.a0, after: SHA.a1, force: false },
            ]),
        ]) {
          const t = run([[200, "", answer]], move);
          const e = yield* Effect.flip(t.effect);
          expect(e._tag, answer).toBe("GitHubFailed");
          expect(reason(e), answer).toBe("update refs: the answer has no updateRefs");
          expect(t.lines()).toEqual(["POST /graphql"]);
        }
      }
    }),
  );

  it.effect(
    "a move is from one commit to another: no value can make it a deletion or a creation",
    () =>
      Effect.gen(function* () {
        for (const [before, after] of <Array<[string, string]>>[
          [SHA.a0, SHA.zero],
          [SHA.zero, SHA.a1],
          [SHA.a0, "new"],
          ["", SHA.a1],
          [SHA.a0, SHA.a1.toUpperCase().replace(/1/g, "G")],
          [SHA.a0, `${SHA.a1}\n`],
        ]) {
          const many = run([], (g) =>
            g.updateBranches("R_1", [{ branch: "a", before, after, force: true }]),
          );
          expect((yield* Effect.flip(many.effect))._tag, `${before} -> ${after}`).toBe(
            "GitHubFailed",
          );
          const one = run([], (g) => g.forceUpdateBranch("R_1", "a", before, after));
          expect((yield* Effect.flip(one.effect))._tag).toBe("GitHubFailed");
          expect([...many.lines(), ...one.lines()]).toEqual([]);
        }
        // A SHA-256 repository's commit ids are 64 digits.
        const long = run([[200, "", '{"data":{"updateRefs":{"clientMutationId":null}}}']], (g) =>
          g.forceUpdateBranch("R_1", "a", "c".repeat(64), "d".repeat(64)),
        );
        yield* long.effect;
      }),
  );

  it.effect(
    "a move is sent again after a 5xx: the second fails on its before if the first went through",
    () =>
      Effect.gen(function* () {
        const t = run(
          [
            [502, "", "{}"],
            [200, "", '{"data":{"updateRefs":{"clientMutationId":null}}}'],
          ],
          (g) => g.forceUpdateBranch("R_1", "pr", SHA.a0, SHA.a1),
        );
        expect((yield* passingTime(t.effect))._tag).toBe("Success");
        expect(t.lines()).toEqual(["POST /graphql", "POST /graphql"]);
      }),
  );

  it.effect("no moves sends nothing", () =>
    Effect.gen(function* () {
      const t = run([], (g) => g.updateBranches("R_1", []));
      yield* t.effect;
      expect(t.lines()).toEqual([]);
    }),
  );
});

describe("GitData: a PR's title", () => {
  // `a_title_is_set_on_the_pull`
  it.effect("aTitleIsSetOnThePull", () =>
    Effect.gen(function* () {
      const t = run([[200, "", "{}"]], (g) => g.setTitle(repo(), 7, "fix: it"));
      yield* t.effect;
      expect(t.lines()).toEqual(["PATCH /repos/o/r/pulls/7"]);
      expect(t.body(0)).toEqual({ title: "fix: it" });
    }),
  );

  it.effect("a title is sent again after a 5xx: it sets a state", () =>
    Effect.gen(function* () {
      const t = run(
        [
          [502, "", "{}"],
          [200, "", "{}"],
        ],
        (g) => g.setTitle(repo(), 7, "t"),
      );
      expect((yield* passingTime(t.effect))._tag).toBe("Success");
      expect(t.calls.length).toBe(2);
    }),
  );

  it.effect("a PR gone is not found; another refusal fails", () =>
    Effect.gen(function* () {
      const gone = run([[404, "", "{}"]], (g) => g.setTitle(repo(), 7, "t"));
      expect((yield* Effect.flip(gone.effect))._tag).toBe("GitHubNotFound");
      const refused = run([[422, "", '{"message":"Validation Failed"}']], (g) =>
        g.setTitle(repo(), 7, "t"),
      );
      expect((yield* Effect.flip(refused.effect))._tag).toBe("GitHubFailed");
    }),
  );
});
