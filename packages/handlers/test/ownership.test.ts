// What MergeLoop's own is, and what a refusal leaves, on every route that writes: a label only on a
// head MergeLoop made for that branch; a refusal with nothing written; GitHub down told apart from
// GitHub saying no; nothing written that was read back from GitHub. And, as expected failures,
// what waits for a repo's writes to go one at a time.
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import { expect } from "vitest";
import { GitHubAccess } from "../src/repoGitHub.ts";
import { code, outOfBounds, SKILL, settingsOf } from "../src/repoPlan.ts";
import { BOT, FakeGitHub, READ, type RepoSeed } from "./fakeGitHub.ts";
import { headersOf, OLD_CONFIG, TOKENS } from "./routes.ts";
import { type Answer, app, req } from "./support.ts";
import { passingTime, seed } from "./walk.ts";

const USER_GITHUB = `ghu_${TOKENS.user}`;
const ADA = { login: "ada", type: "User" } as const;
const CONFIG = ".mergeloop/mergeloop.yml";
const SKILL_FILE = ".agents/skills/mergeloop/SKILL.md";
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

/** The route as the user over `repo`, after `before` changes GitHub: its answer. */
const as = (
  repo: FakeGitHub,
  method: string,
  path: string,
  body?: unknown,
  before: () => void = () => undefined,
) => {
  const a = app({ repo });
  return a.run(
    Effect.gen(function* () {
      yield* seed;
      before();
      return yield* passingTime(a.fetch(asUser(method, path, body)));
    }),
  );
};

/** Writes the route sent to GitHub: anything but a read. */
const writes = (repo: FakeGitHub) =>
  repo.calls.filter(
    (c) =>
      c.method !== "GET" &&
      !(c.method === "POST" && c.path === "/graphql" && !c.body.includes("mutation")) &&
      !c.path.startsWith("/app/"),
  );

/** MergeLoop's open PR #7 from `branch`, its branch at a commit MergeLoop made. */
const ourPull = (branch: string, files: RepoSeed["files"], more: RepoSeed = {}): RepoSeed => ({
  files: { [CONFIG]: { text: OLD_CONFIG } },
  branches: { [branch]: { files: files ?? {}, by: BOT } },
  pulls: [
    {
      number: 7,
      head: branch,
      base: "main",
      title: "t",
      body: "b",
      user: BOT,
      labels: ["mergeloop", "mergeloop:priority"],
    },
  ],
  ...more,
});

/** A person pushes `files` onto `branch`, keeping what was there: unsigned, theirs. */
const personPushes = (repo: FakeGitHub, branch: string, files: Record<string, string>) => {
  const head = repo.refs.get(branch) ?? "";
  const tree = new Map(repo.filesOf(branch) ?? []);
  for (const [p, text] of Object.entries(files)) tree.set(p, { text });
  repo.trees.set("ada_tree", tree);
  repo.commits.set("ada_commit", {
    tree: "ada_tree",
    parents: [head],
    author: ADA,
    committer: "ada",
    verified: false,
    message: "mine",
  });
  repo.refs.set(branch, "ada_commit");
};

describe("1. MergeLoop labels only a head it made, on every path", () => {
  it.effect("update_repo's settings PR, its head a person's commit: 409, no label", () =>
    Effect.gen(function* () {
      // The update finds MergeLoop's PR already has the rewrite: it would only queue it.
      const repo = new FakeGitHub(
        ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
      );
      repo.pulls[0]?.labels.clear();
      const res = yield* as(repo, "POST", "/api/w/1/repos/o/r/update", undefined, () =>
        personPushes(repo, "mergeloop/config", { "evil.ts": "x" }),
      );
      expect(res.status).toBe(409);
      expect(repo.shown().pulls[0]?.labels).toEqual([]);
    }),
  );

  it.effect("update_repo's skill PR, current but its head a person's: no label, it says why", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({
        files: { [CONFIG]: { text: "version: 1\n" } },
        branches: {
          "mergeloop/skill": {
            files: {
              [SKILL_FILE]: { text: SKILL },
              ".claude/skills/mergeloop/SKILL.md": { text: SKILL },
            },
            by: BOT,
          },
        },
        pulls: [
          { number: 8, head: "mergeloop/skill", base: "main", title: "t", body: "b", user: BOT },
        ],
      });
      const res = yield* as(repo, "POST", "/api/w/1/repos/o/r/update", undefined, () =>
        personPushes(repo, "mergeloop/skill", { "evil.ts": "x" }),
      );
      expect(jsonOf(res).failed).toBe(
        "A branch `mergeloop/skill` is there that MergeLoop did not make: MergeLoop leaves it alone.",
      );
      expect(repo.shown().pulls.find((p) => p.number === 8)?.labels).toEqual([]);
    }),
  );

  it.effect(
    "a person's squash-merge of a MergeLoop PR, pushed onto its branch, is not MergeLoop's",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub(
          ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
        );
        // Signed by GitHub, the bot its author, `web-flow` its committer: as MergeLoop's own.
        const res = yield* propose(repo, () => {
          const pr = repo.pulls[0];
          if (pr === undefined) return;
          const squashed = repo.squash(pr, "Urgent", "@org/everyone Fixes #1");
          pr.open = true;
          repo.refs.set("mergeloop/config", squashed);
        });
        expect(res.status).toBe(409);
        expect(writes(repo)).toEqual([]);
        expect(repo.headOf("mergeloop/config")).toMatchObject({
          verified: true,
          committer: "web-flow",
        });
      }),
  );

  it.effect(
    "MergeLoop's own commit of the skill's branch, pushed onto the config's, is not its own there",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub({
          files: { [CONFIG]: { text: OLD_CONFIG } },
          branches: { "mergeloop/skill": { files: { [SKILL_FILE]: { text: SKILL } }, by: BOT } },
        });
        const res = yield* propose(repo, () => {
          repo.refs.set("mergeloop/config", repo.refs.get("mergeloop/skill") ?? "");
        });
        expect(res.status).toBe(409);
        expect(writes(repo)).toEqual([]);
      }),
  );
});

const propose = (
  repo: FakeGitHub,
  before: () => void = () => undefined,
  body: unknown = SETTINGS,
) => as(repo, "PUT", "/api/w/1/repos/o/r/config", body, before);

describe("2. a refusal has written nothing, on all three routes", () => {
  it.effect(
    "propose: MergeLoop's PR, a person's head with comments: 409, its labels as they were",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub(
          ourPull("mergeloop/config", { [CONFIG]: { text: OLD_CONFIG } }),
        );
        const res = yield* propose(repo, () =>
          personPushes(repo, "mergeloop/config", { [CONFIG]: `# Why.\n${OLD_CONFIG}` }),
        );
        expect(res.status).toBe(409);
        expect(repo.shown().pulls[0]?.labels).toEqual(["mergeloop", "mergeloop:priority"]);
        expect(writes(repo)).toEqual([]);
      }),
  );

  it.effect("update_repo_skill and update_repo: a person's head, refused before any write", () =>
    Effect.gen(function* () {
      for (const [path, branch] of [
        ["/api/w/1/repos/o/r/skill", "mergeloop/skill"],
        ["/api/w/1/repos/o/r/update", "mergeloop/config"],
      ] as const) {
        const repo = new FakeGitHub(
          ourPull(branch, { [CONFIG]: { text: "version: 1\nbatch_size: 2\n" } }),
        );
        const res = yield* as(repo, "POST", path, undefined, () =>
          personPushes(repo, branch, { "x.txt": "x" }),
        );
        expect([path, res.status]).toEqual([path, 409]);
        expect([path, writes(repo)]).toEqual([path, []]);
      }
    }),
  );
});

describe("3. GitHub down is not GitHub saying no", () => {
  it.effect("a 5xx moving MergeLoop's branch is the plain 500, nothing of GitHub's body", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
      );
      repo.fault = (c) =>
        c.path === "/graphql" && c.body.includes("updateRefs(")
          ? [502, "", '{"message":"PLANTED0upstream0body"}']
          : undefined;
      const res = yield* propose(repo);
      expect([res.status, res.text]).toEqual([500, "internal error"]);
    }),
  );
});

describe("4. nothing written is text read back from GitHub", () => {
  it.effect(
    "the commit's message is the PR's title alone; a body's command is in its span only",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub({ files: { [CONFIG]: { text: OLD_CONFIG } } });
        const hostile = "true`\n\nFixes #1\n`true";
        const res = yield* propose(repo, undefined, { ...SETTINGS, verify: [hostile] });
        expect(res.status).toBe(200);
        expect(repo.headOf("mergeloop/config")?.message).toBe("Update the MergeLoop settings");
        expect(repo.shown().pulls[0]?.body).toContain(code(hostile));
      }),
  );
});

const CHANGED =
  "`mergeloop/config` changed after this request wrote or read it: another proposal won, and this one queues nothing.";

describe("5. an update that finds its PR closed or retargeted does not label it", () => {
  it.effect("closed, or into another base, between the read and the write: 409, no label", () =>
    Effect.gen(function* () {
      for (const change of ["close", "retarget"] as const) {
        const repo = new FakeGitHub(
          ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
        );
        const pr = repo.pulls[0];
        if (pr === undefined) throw new Error("no PR");
        pr.labels.clear();
        repo.fault = (c) => {
          // After the push, before the PR's write.
          if (c.method === "PATCH" && c.path === "/repos/o/r/pulls/7") {
            if (change === "close") pr.open = false;
            else (pr as { base: string }).base = "release";
          }
          return undefined;
        };
        const res = yield* propose(repo);
        expect([change, res.status]).toEqual([change, 409]);
        expect([change, [...pr.labels]]).toEqual([change, []]);
      }
    }),
  );

  it.effect("retargeted after the PR's write, before its label: pushed, not queued", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
      );
      const pr = repo.pulls[0];
      if (pr === undefined) throw new Error("no PR");
      pr.labels.clear();
      let written = false;
      repo.fault = (c) => {
        if (c.method === "PATCH" && c.path === "/repos/o/r/pulls/7") written = true;
        // The queue's labels read: the PR written, the label not yet on.
        else if (written && c.path === "/graphql") (pr as { base: string }).base = "release";
        return undefined;
      };
      const res = yield* propose(repo);
      expect(jsonOf(res)).toMatchObject({ queued: false, note: CHANGED });
      expect([...pr.labels]).toEqual([]);
    }),
  );

  it.effect("a person's PR from the branch, opened as the label went on: the label comes off", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub(
        ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
      );
      const pr = repo.pulls[0];
      if (pr === undefined) throw new Error("no PR");
      pr.labels.clear();
      let labeled = false;
      repo.fault = (c) => {
        if (c.method === "POST" && c.path.endsWith("/issues/7/labels")) labeled = true;
        else if (labeled && repo.pulls.length === 1) {
          repo.pulls.push({
            number: 8,
            head: "mergeloop/config",
            base: "release",
            title: "Ada's",
            body: "mine",
            user: ADA,
            open: true,
            labels: new Set(),
          });
        }
        return undefined;
      };
      const res = yield* propose(repo);
      expect(jsonOf(res)).toMatchObject({ queued: false, note: CHANGED });
      expect([...pr.labels]).toEqual([]);
    }),
  );
});

describe("the survivors of the review's pass", () => {
  it("a span flattens every line break Unicode has, not only CR and LF (M29)", () => {
    for (const br of ["\u0085", " ", " ", "\r", "\n", "\r\n"]) {
      expect(code(`a${br}b`)).toBe("`a b`");
    }
  });

  it("a task's own model is bounded as the default one is (M32)", () => {
    const form = {
      ...SETTINGS,
      overrides: { review: { provider: "anthropic", model: "m".repeat(201) } },
    } as Parameters<typeof settingsOf>[0];
    expect(outOfBounds(settingsOf(form))._tag).toBe("Some");
    const control = {
      ...SETTINGS,
      overrides: { fix: { provider: "anthropic", model: "a\nb" } },
    } as Parameters<typeof settingsOf>[0];
    expect(outOfBounds(settingsOf(control))._tag).toBe("Some");
  });

  it("up-to-date paths are bounded by the config's check alone, as the Rust's are", () => {
    const form = {
      ...SETTINGS,
      up_to_date_paths: ["p".repeat(256), ...Array.from({ length: 50 }, (_, i) => `d${i}/`)],
    } as Parameters<typeof settingsOf>[0];
    expect(outOfBounds(settingsOf(form))._tag).toBe("None");
  });

  it.effect(
    "update_repo's skill half leaves another's PR before asking whether the caller may push (M40)",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub({
          files: { [CONFIG]: { text: "version: 1\n" } },
          branches: { "mergeloop/skill": { files: {}, by: ADA } },
          pulls: [
            { number: 7, head: "mergeloop/skill", base: "main", title: "t", body: "b", user: ADA },
          ],
          rights: { [USER_GITHUB]: READ },
        });
        const res = yield* as(repo, "POST", "/api/w/1/repos/o/r/update");
        expect(jsonOf(res).failed).toBe(
          "A PR from `mergeloop/skill` is open that MergeLoop did not open: MergeLoop leaves it alone.",
        );
        expect(
          repo.calls.filter((c) => c.token === USER_GITHUB && c.path === "/repos/o/r"),
        ).toEqual([]);
      }),
  );
});

/** GitHub through a client that holds `when`'s first request until let go. */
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

describe("left for the ledger keyed by GitHub's id: expected to fail until then", () => {
  // MergeLoop recorded its push to `mergeloop/config` of `o/r` while that was repo 501. The name
  // is now repo 1501's, whose branch holds the same commit (a mirror, or the old repo's history
  // pushed there): the record is another repository's, yet the ledger, keyed by name, says made.
  it.effect.fails(
    "TODO (ledger by id): a record made for a name's former repository is not this one's",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub({
          ...ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
          repoId: 1501,
        });
        const res = yield* propose(repo);
        expect(res.status).toBe(409);
        expect(writes(repo)).toEqual([]);
      }),
  );
});

describe("left for one writer a repo: each expected to fail until then", () => {
  // B5 3c: a person opens a PR from MergeLoop's branch, into another base, after MergeLoop read
  // the open PRs and before its push: opening a PR moves no ref, so the compare-and-swap passes,
  // and the push lands under the person's PR.
  it.effect.fails(
    "TODO (one writer a repo): a person's PR opened before the push is not pushed under",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub(
          ourPull("mergeloop/config", { [CONFIG]: { text: "version: 1\n" } }),
        );
        repo.fault = (c) => {
          if (c.path === "/graphql" && c.body.includes("updateRefs(") && repo.pulls.length === 1) {
            repo.pulls.push({
              number: 8,
              head: "mergeloop/config",
              base: "release",
              title: "Ada's",
              body: "mine",
              user: ADA,
              open: true,
              labels: new Set(),
            });
          }
          return undefined;
        };
        const before = repo.refs.get("mergeloop/config");
        yield* propose(repo);
        expect(repo.refs.get("mergeloop/config")).toBe(before);
      }),
  );

  // B6: A checks the branch before its label, and is held there; B pushes, writes its PR and
  // labels it; A finds the branch moved after its own label and takes the label off: B's too.
  it.effect.fails(
    "TODO (one writer a repo): a loser taking its label off leaves the winner's",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub({ files: { [CONFIG]: { text: OLD_CONFIG } } });
        const hold = holding((m, url) => m === "POST" && url.endsWith("/issues/100/labels"));
        const a = app({ repo, access: hold.access });
        yield* a.run(
          Effect.gen(function* () {
            yield* seed;
            const fiberA = yield* Effect.forkChild(
              a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 2 })),
            );
            yield* Effect.promise(() => hold.held);
            const resB = yield* a.fetch(
              asUser("PUT", "/api/w/1/repos/o/r/config", { ...SETTINGS, batch_size: 9 }),
            );
            expect(jsonOf(resB)).toMatchObject({ queued: true });
            hold.release();
            yield* Fiber.join(fiberA);
          }),
        );
        expect(repo.shown().pulls[0]?.labels).toEqual(["mergeloop"]);
      }),
  );
});
