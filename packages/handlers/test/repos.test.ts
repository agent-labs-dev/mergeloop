// The repo routes at the HTTP level, GitHub faked as a repo that keeps its state
// (`fakeGitHub.ts`): the Rust's tests of them by name, from `crates/web/src/lib.rs` and the unit
// tests of `api.rs`; then what each write sends GitHub, in order, with which token; how GitHub's
// failures answer; each route's budget; and where these differ from the Rust on purpose.
import { describe, it } from "@effect/vitest";
import { ApiViews } from "@mergeloop/api/routes";
import { RepoConfig, RepoName } from "@mergeloop/core";
import { User } from "@mergeloop/github";
import { Settings, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import {
  configUpdate,
  dequeuesFirst,
  SKILL,
  settingsOf,
  skillCopy,
  skillLookups,
  skillPlan,
} from "../src/repoPlan.ts";
import { BUDGETS, withBudget } from "../src/repoSettings.ts";
import {
  ADMIN,
  BOT,
  FakeGitHub,
  installationToken,
  READ,
  type RepoSeed,
  WRITE,
} from "./fakeGitHub.ts";
import { headersOf, OLD_CONFIG, TOKENS } from "./routes.ts";
import { REPOS } from "./seed.ts";
import { type Answer, app, type Call, github, INSTANCE, req, T0 } from "./support.ts";
import { passingTime, seed } from "./walk.ts";

const USER_GITHUB = `ghu_${TOKENS.user}`;
const INSTALLATION = installationToken(1);

const ok = (body: unknown): readonly [number, string, string] => [200, "", JSON.stringify(body)];
const jsonOf = (a: Answer) => JSON.parse(a.text) as Record<string, unknown>;

/** A request as the signed-in user of workspace 1, with a JSON body if any. */
const asUser = (method: string, path: string, body?: unknown) =>
  req(method, path, {
    headers: {
      ...headersOf("user"),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** The request lines GitHub got, each with who sent it. */
const lines = (calls: ReadonlyArray<Call>) =>
  calls.map((c) => {
    const who =
      c.token === INSTALLATION
        ? "app"
        : c.token === USER_GITHUB
          ? "user"
          : c.token.startsWith("eyJ")
            ? "jwt"
            : c.token;
    const query = c.method === "POST" && c.path === "/graphql" ? graphqlName(c.body) : "";
    return `${who} ${c.method} ${c.path}${query}`;
  });

/** Which of the files' queries a GraphQL request is. */
const graphqlName = (body: string) => {
  const q = (JSON.parse(body) as { query: string }).query;
  if (q.includes("c0: file(path:")) return " config file";
  if (q.includes("file(path: $path)")) return " default branch file";
  if (q.includes("object(expression: $expr)")) return " branch file";
  if (q.includes("pullRequests(headRefName:")) return " objects at";
  if (q.includes("pullRequest(number:")) return " pull request";
  return " ?";
};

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

describe("crates/web/src/lib.rs", () => {
  it.effect("a_github_token_with_admin_turns_a_repo_on", () => {
    const repo = new FakeGitHub({ rights: { ghp_y: ADMIN, ghp_z: WRITE } });
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const set = (auth: string, path: string) =>
          a.fetch(
            req("PUT", path, {
              headers: { authorization: auth, "content-type": "application/json" },
              body: '{"enabled":true}',
            }),
          );
        const enabled = Effect.flatMap(Workspaces, (w) =>
          Effect.map(w.repoState(1, REPOS.readable.repoId), (s) =>
            Option.getOrNull(Option.flatMap(s, (x) => x.enabled)),
          ),
        );
        // Reads the repo, but does not administer it.
        let res = yield* set("Bearer ghp_z", "/api/w/1/repos/o/r");
        expect(res.status).toBe(403);
        expect(res.text).toBe("You need admin access to o/r for this.");
        expect(yield* enabled).toBe(null);
        // Administers it, but names another workspace.
        res = yield* set("Bearer ghp_y", "/api/w/2/repos/o/r");
        expect(res.status).toBe(404);
        res = yield* set("Bearer ghp_y", "/api/w/1/repos/o/r");
        expect(res.status).toBe(204);
        expect(yield* enabled).toBe(true);
        // A call across the workspace still needs a sign-in, and says so.
        res = yield* a.fetch(
          req("GET", "/api/w/1/repos", { headers: { authorization: "Bearer ghp_y" } }),
        );
        expect(res.status).toBe(403);
        expect(res.text).toContain("spans a workspace");
      }),
    );
  });

  it.effect("the_repos_listed_are_those_a_faked_github_gives_the_installation", () => {
    // GitHub's listing names `total_count`, which ours reads; the Rust's fake left it out.
    const a = app({
      seed: {
        listing: [
          { id: 501, full_name: "o/r", private: false },
          { id: 503, full_name: "o/unread", private: true, unread: true },
        ],
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("GET", "/api/w/1/repos"));
        expect(res.status).toBe(200);
        const names = (JSON.parse(res.text) as Array<{ repo: string }>).map((r) => r.repo);
        expect(names).toEqual(["o/r"]);
      }),
    );
  });

  it.effect("a_token_is_checked_against_a_faked_github", () => {
    const repo = new FakeGitHub({ rights: { ghp_admin: ADMIN, ghp_dev: WRITE } });
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const set = (token: string) =>
          a.fetch(
            req("PUT", "/api/w/1/repos/o/r", {
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
              body: '{"enabled":true}',
            }),
          );
        const dev = yield* set("ghp_dev");
        expect(dev.status).toBe(403);
        expect(dev.text).toBe("You need admin access to o/r for this.");
        expect((yield* set("ghp_admin")).status).toBe(204);
        expect(repo.calls.map((c) => `${c.token} ${c.path}`)).toContain("ghp_admin /repos/o/r");
      }),
    );
  });

  it.effect("a_user_reaches_only_their_workspaces (its repos halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        for (const path of ["/api/w/2/repos", "/api/w/2/repos/o/r/config"]) {
          expect((yield* a.fetch(asUser("GET", path))).status, path).toBe(404);
        }
        expect((yield* a.fetch(asUser("GET", "/api/w/1/repos"))).status).toBe(200);
      }),
    );
  });

  it.effect("a_user_reaches_only_the_repos_they_can_read (its repos halves)", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        for (const path of ["/api/w/1/repos/o/secret/config", "/api/w/1/repos/o/secret/skill"]) {
          expect((yield* a.fetch(asUser("GET", path))).status, path).toBe(404);
        }
        for (const path of ["/api/w/1/repos/o/secret/update", "/api/w/1/repos/o/secret/skill"]) {
          expect((yield* a.fetch(asUser("POST", path))).status, path).toBe(404);
        }
        // Nothing asked of GitHub as the installation.
        expect(a.repo.calls.filter((c) => c.token === INSTALLATION)).toEqual([]);
      }),
    );
  });
});

/** The settings form's PUT body, as the browser sent it: `FORM` of the Rust's tests. */
const FORM =
  '{"label":"mergeloop","batch_size":8,"provider":"anthropic","model":"claude-sonnet-5-5","effort":"medium","overrides":{"rebase":{"provider":"openai","model":"gpt-6-luna"},"fix":null,"review":{"provider":"anthropic","model":"claude-fable-5-1"}},"verify":["cargo check"],"fix_ci":true,"fix_ci_attempts":2,"branches":["release"],"up_to_date_paths":["alembic/versions/**"],"review":{"enabled":null,"bars":[]}}';
const FORM_OVERRIDES =
  '"overrides":{"rebase":{"provider":"openai","model":"gpt-6-luna"},"fix":null,"review":{"provider":"anthropic","model":"claude-fable-5-1"}},';
const view = (json: string) =>
  settingsOf(Schema.decodeUnknownSync(ApiViews.RepoSettingsIn)(JSON.parse(json)));
const settings = () => view(FORM);
/** A file that says nothing over `s`, and one that spells out a setting it already follows. */
const files = (s: RepoConfig.RepoSettings) => {
  const current = RepoConfig.toYaml(s, s);
  return [current, `${current}label: ${s.label}\n`] as const;
};
const some = (t: string) => Option.some(Option.some(t));

describe("crates/web/src/api.rs", () => {
  it("the_form_s_task_models_reach_the_file", () => {
    const old = FORM.replace(FORM_OVERRIDES, "");
    expect(old.includes("overrides")).toBe(false);
    const defaults = view(old);
    const read = RepoConfig.fromFile(RepoConfig.toYaml(view(FORM), defaults), defaults);
    if (read._tag === "Failure") throw new Error(read.failure);
    const r = read.success.agent;
    expect(RepoConfig.agentModel(r, "rebase")).toEqual(["openai", "gpt-6-luna"]);
    expect(RepoConfig.agentModel(r, "fix")).toEqual(["anthropic", "claude-sonnet-5-5"]);
    expect(RepoConfig.agentModel(r, "review")).toEqual(["anthropic", "claude-fable-5-1"]);
    const yaml = RepoConfig.toYaml(view(old), defaults);
    expect(yaml.includes("overrides")).toBe(false);
    const again = RepoConfig.fromFile(yaml, defaults);
    if (again._tag === "Failure") throw new Error(again.failure);
    expect(RepoConfig.agentModel(again.success.agent, "review")).toEqual([
      "anthropic",
      "claude-sonnet-5-5",
    ]);
  });

  it("an_update_opens_a_pr_only_for_a_file_out_of_date", () => {
    const s = settings();
    const [current, old] = files(s);
    expect(configUpdate(s, current, Option.none(), s)).toBe("current");
    expect(configUpdate(s, old, Option.none(), s)).toBe("propose");
  });

  it("an_update_keeps_off_an_open_pr_that_changes_the_settings", () => {
    const s = settings();
    const theirs = RepoConfig.toYaml({ ...s, batch_size: s.batch_size + 1 }, s);
    const [current, old] = files(s);
    expect(configUpdate(s, old, some(theirs), s)).toBe("leave");
    expect(configUpdate(s, old, some("not: [settings"), s)).toBe("leave");
    // Nothing to update, so nothing to say about the PR either.
    expect(configUpdate(s, current, some(theirs), s)).toBe("current");
  });

  it("an_update_keeps_off_an_open_pr_it_would_lose_comments_of", () => {
    const s = settings();
    const [current, old] = files(s);
    expect(configUpdate(s, old, some(`# Why.\n${old}`), s)).toBe("keepComments");
    const onTheBranch = `${old}# Why.\n`;
    expect(configUpdate(s, onTheBranch, some(old), s)).toBe("keepComments");
    // Without a PR there is nothing queued to protect: the new one opens, unqueued.
    expect(configUpdate(s, onTheBranch, Option.none(), s)).toBe("propose");
    // A rewrite the open PR already has pushes nothing.
    expect(configUpdate(s, onTheBranch, some(current), s)).toBe("queue");
  });

  it("a_repair_pr_for_a_file_that_does_not_parse_can_be_updated_again", () => {
    const s = settings();
    const [current] = files(s);
    expect(dequeuesFirst(true, Option.some(current), s)).toBe(true);
    expect(dequeuesFirst(false, Option.some(current), s)).toBe(false);
    // Each submission reaches the push: nothing reads labels from the broken file.
    for (let i = 0; i < 2; i++) {
      expect(dequeuesFirst(true, Option.some("# Why.\nnot: [settings"), s)).toBe(false);
    }
  });

  it.effect("a_skill_failure_keeps_what_the_settings_pr_did", () => {
    // At the route: the settings' PR opens and is queued; the skill's half fails, and says why.
    const repo = new FakeGitHub({ files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } } });
    repo.fault = (call) =>
      call.path === "/graphql" && graphqlName(call.body) === " objects at"
        ? [200, "", '{"errors":[{"type":"FORBIDDEN","message":"no"}]}']
        : undefined;
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("POST", "/api/w/1/repos/o/r/update"));
        expect(res.status).toBe(200);
        const v = jsonOf(res) as {
          pulls: Array<{ file: string; queued: boolean }>;
          failed: string | null;
        };
        expect(v.pulls.map((p) => [p.file, p.queued])).toEqual([["settings", true]]);
        expect(v.failed).toBe("MergeLoop could not update the skill.");
      }),
    );
  });

  it("an_update_pushes_nothing_to_an_open_pr_that_has_it", () => {
    const s = settings();
    const [current, old] = files(s);
    expect(configUpdate(s, old, some(current), s)).toBe("queue");
    // An older update's PR has the same settings in the old shape.
    expect(configUpdate(s, old, some(old), s)).toBe("propose");
  });

  it("a_skill_update_writes_each_copy_that_is_not_the_current_skill", () => {
    const [a, c] = [".agents/skills/mergeloop/SKILL.md", ".claude/skills/mergeloop/SKILL.md"];
    const copy = (p: string, t: string | null) => [p, Option.fromNullishOr(t)] as const;
    expect(skillPlan([copy(a, SKILL), copy(c, SKILL)], [])).toEqual(["current", []]);
    expect(skillPlan([copy(a, "old"), copy(c, SKILL)], [])).toEqual(["outdated", [a]]);
    expect(skillPlan([copy(a, SKILL), copy(c, null)], [])).toEqual(["outdated", [c]]);
    expect(skillPlan([copy(a, null), copy(c, null)], [])).toEqual(["missing", [a, c]]);
    // Both dirs link elsewhere: nothing to write.
    expect(skillPlan([], [])).toEqual(["current", []]);
    // A copy under the old name is out of date, though it is the current skill.
    const legacy = [".agents/skills/mergepatrol/SKILL.md"];
    expect(skillPlan([copy(a, null), copy(c, null)], legacy)).toEqual(["outdated", [a, c]]);
    expect(skillPlan([copy(a, SKILL), copy(c, SKILL)], legacy)).toEqual(["outdated", []]);
  });

  it("a_skills_dir_that_links_elsewhere_at_any_step_is_left_alone", () => {
    const dir = Option.some({ _tag: "Tree" as const, entries: [] });
    const link = Option.some({ _tag: "Blob" as const, text: "../.agents/skills" });
    const text = (t: string) => Option.some({ _tag: "Blob" as const, text: t });
    const none = Option.none();
    const copy = (t: string | null, onBranch: string | null, legacy: boolean) =>
      Option.some({
        text: Option.fromNullishOr(t),
        onBranch: Option.fromNullishOr(onBranch),
        legacy,
      });
    // A real copy, and the update's branch with the current skill.
    expect(skillCopy([dir, dir, dir, text("old"), text(SKILL), none])).toEqual(
      copy("old", SKILL, false),
    );
    // No copy yet.
    expect(skillCopy([dir, none, none, none, none, none])).toEqual(copy(null, null, false));
    // Only the copy under the old name.
    expect(skillCopy([dir, dir, none, none, none, text(SKILL)])).toEqual(copy(null, null, true));
    // A link at the top, at `skills`, at `mergeloop`, or the file itself.
    expect(skillCopy([link, none, none, none, none, none])).toEqual(Option.none());
    expect(skillCopy([dir, link, none, none, none, none])).toEqual(Option.none());
    expect(skillCopy([dir, dir, link, none, none, none])).toEqual(Option.none());
    const fileLink = Option.some({
      _tag: "Tree" as const,
      entries: [["SKILL.md", 0o120000] as const],
    });
    expect(skillCopy([dir, dir, fileLink, text("../../x/SKILL.md"), none, none])).toEqual(
      Option.none(),
    );
    const lookups = skillLookups(".claude/skills");
    expect(lookups[0]?.[1]).toBe(".claude");
    expect(lookups[3]?.[1]).toBe(".claude/skills/mergeloop/SKILL.md");
    expect(lookups[5]?.[1]).toBe(".claude/skills/mergepatrol/SKILL.md");
  });
});

describe("what each write sends GitHub, in order, as whom", () => {
  it.effect(
    "propose_repo_config: reads as the App, asks whether the user may push, pushes as the App, labels as the user",
    () => {
      const repo = new FakeGitHub({ files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } } });
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const res = yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", SETTINGS));
          expect(res.status).toBe(200);
          expect(res.text).toBe(
            '{"file":"settings","pull_request":{"number":100,"url":"https://github.com/o/r/pull/100"},"queued":true,"note":null}',
          );
          expect(lines(repo.calls)).toEqual([
            // `caller.repo`: the user's repos of the installation, auth's.
            "user GET /user/installations/1/repositories?per_page=100&page=1",
            // As the Rust: the installation's token, the config file. Then the one decision that
            // MergeLoop's branch is MergeLoop's: every open PR from it, and its head.
            "jwt POST /app/installations/1/access_tokens",
            "app POST /graphql config file",
            "app GET /repos/o/r/pulls?state=open&head=o:mergeloop/config&per_page=100",
            "app GET /repos/o/r/branches/mergeloop%2Fconfig",
            // Ours: GitHub's word that the user may push, with their token.
            "user GET /repos/o/r",
            // `propose_file`: the decision again, at the write, and the repo's id.
            "app GET /repos/o/r/pulls?state=open&head=o:mergeloop/config&per_page=100",
            "app GET /repos/o/r/branches/mergeloop%2Fconfig",
            "app GET /repos/o/r",
            "app POST /repos/o/r/git/blobs",
            "app GET /repos/o/r/git/commits/c1",
            "app POST /repos/o/r/git/trees",
            "app POST /repos/o/r/git/commits",
            // Read as absent: created, never updated.
            "app POST /repos/o/r/git/refs",
            // The PR is opened only while the branch holds this proposal's commit, and after.
            "app GET /repos/o/r/branches/mergeloop%2Fconfig",
            "jwt GET /app",
            "app POST /repos/o/r/pulls",
            "app GET /repos/o/r/branches/mergeloop%2Fconfig",
            // `queue_update`: the labels the file sets; the decision before the label and after.
            "app POST /graphql config file",
            "app GET /repos/o/r/pulls?state=open&head=o:mergeloop/config&per_page=100",
            "app GET /repos/o/r/branches/mergeloop%2Fconfig",
            "user POST /repos/o/r/issues/100/labels",
            "app GET /repos/o/r/pulls?state=open&head=o:mergeloop/config&per_page=100",
            "app GET /repos/o/r/branches/mergeloop%2Fconfig",
          ]);
          const pr = repo.shown().pulls[0];
          expect(pr?.by).toBe(BOT.login);
          expect(pr?.title).toBe("Update the MergeLoop settings");
          expect(pr?.labels).toEqual(["mergeloop"]);
          expect(a.woken).toEqual(["1 o/r (501) #100"]);
          const body = (c: Call) => JSON.parse(c.body) as Record<string, unknown>;
          const posted = repo.calls.find(
            (c) => c.path === "/repos/o/r/pulls" && c.method === "POST",
          );
          expect(Object.keys(body(posted as Call))).toEqual(["title", "body", "head", "base"]);
          expect(body(posted as Call).head).toBe("mergeloop/config");
        }),
      );
    },
  );

  it.effect(
    "propose_repo_config: a PR that would lose comments is dequeued as the user first, and held",
    () => {
      const withComment = `# Why.\n${OLD_CONFIG}`;
      const repo = new FakeGitHub({
        files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
        branches: {
          "mergeloop/config": {
            files: { ".mergeloop/mergeloop.yml": { text: withComment } },
            by: BOT,
          },
        },
        pulls: [
          {
            number: 7,
            head: "mergeloop/config",
            base: "main",
            title: "t",
            body: "b",
            user: BOT,
            labels: ["mergeloop", "mergeloop:priority"],
          },
        ],
      });
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const res = yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", SETTINGS));
          expect(jsonOf(res)).toEqual({
            file: "settings",
            pull_request: { number: 7, url: "https://github.com/o/r/pull/7" },
            queued: false,
            note: "This drops the file's comments: carry them over, then queue this PR.",
          });
          const sent = lines(repo.calls);
          const firstPush = sent.findIndex((l) => l.includes("git/blobs"));
          const removes = sent.filter((l) => l.startsWith("user DELETE"));
          expect(removes).toEqual([
            "user DELETE /repos/o/r/issues/7/labels/mergeloop",
            "user DELETE /repos/o/r/issues/7/labels/mergeloop%3Apriority",
          ]);
          expect(sent.indexOf(removes[0] as string)).toBeLessThan(firstPush);
          expect(sent.indexOf("user GET /repos/o/r")).toBeLessThan(
            sent.indexOf(removes[0] as string),
          );
          expect(repo.shown().pulls).toHaveLength(1);
          expect(repo.shown().pulls[0]?.labels).toEqual([]);
        }),
      );
    },
  );

  it.effect(
    "update_repo: the open PR that has the update is queued, nothing pushed; run again, nothing more",
    () => {
      const s = view(
        JSON.stringify({
          ...SETTINGS,
          batch_size: 8,
          model: "m",
          effort: "medium",
          fix_ci_attempts: 3,
        }),
      );
      const rewritten = RepoConfig.toYaml(s, s);
      const repo = new FakeGitHub({
        files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
        branches: {
          "mergeloop/config": {
            files: { ".mergeloop/mergeloop.yml": { text: rewritten } },
            by: BOT,
          },
        },
        pulls: [
          { number: 7, head: "mergeloop/config", base: "main", title: "t", body: "b", user: BOT },
        ],
      });
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const first = yield* a.fetch(asUser("POST", "/api/w/1/repos/o/r/update"));
          const again = yield* a.fetch(asUser("POST", "/api/w/1/repos/o/r/update"));
          for (const res of [first, again]) {
            const v = jsonOf(res) as { pulls: Array<{ pull_request: { number: number } }> };
            // The seeded PR is #7, and the fake numbers the next from 101.
            expect(v.pulls.map((p) => p.pull_request.number)).toEqual([7, 101]);
          }
          expect(repo.calls.filter((c) => c.path.includes("refs/heads/mergeloop/config"))).toEqual(
            [],
          );
          expect(repo.shown().pulls.filter((p) => p.open)).toHaveLength(2);
        }),
      );
    },
  );
});

describe("GitHub's failures, as the Rust's ApiError answers them", () => {
  it.effect("a used up rate limit is 503, with Retry-After, saying when it resets", () => {
    const repo = new FakeGitHub();
    const reset = T0 / 1000 + 1800;
    repo.fault = (call) =>
      call.path === "/graphql"
        ? [
            403,
            `x-ratelimit-remaining: 0\r\nx-ratelimit-reset: ${reset}\r\n`,
            '{"message":"API rate limit exceeded for 1.2.3.4"}',
          ]
        : undefined;
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("GET", "/api/w/1/repos/o/r/config"));
        expect(res.status).toBe(503);
        expect(res.headers["retry-after"]).toBe("1800");
        expect(res.text).toBe(
          "GitHub's API rate limit is used up: it resets at 12:30:00Z, in 30 min.",
        );
      }),
    );
  });

  it.effect(
    "a 5xx is 500 `internal error`, after the read's retries; nothing of GitHub's body",
    () => {
      const repo = new FakeGitHub();
      repo.fault = (call) =>
        call.path === "/graphql" ? [502, "", '{"message":"secret upstream"}'] : undefined;
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const res = yield* passingTime(a.fetch(asUser("GET", "/api/w/1/repos/o/r/skill")));
          expect([res.status, res.text]).toEqual([500, "internal error"]);
          expect(repo.calls.filter((c) => c.path === "/graphql")).toHaveLength(5);
        }),
      );
    },
  );

  it.effect(
    "a refused label is the PR's note, the user's to read; a refused push the caller's 403",
    () => {
      const repo = new FakeGitHub({
        files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
        rights: { [USER_GITHUB]: READ },
      });
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const res = yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", SETTINGS));
          expect([res.status, res.text]).toEqual([
            403,
            "GitHub says you may not push to o/r, so MergeLoop opens no PR in it for you.",
          ]);
          expect(repo.writes).toBe(0);
          expect(repo.blobs.size).toBe(0);
        }),
      );
    },
  );

  it.effect("a branch that is not MergeLoop's is 409, saying so, nothing written", () => {
    const repo = new FakeGitHub({
      files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
      branches: { "mergeloop/config": { files: {}, by: { login: "ada", type: "User" } } },
    });
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", SETTINGS));
        expect([res.status, res.text]).toEqual([
          409,
          "A branch `mergeloop/config` is there that MergeLoop did not make: MergeLoop leaves it alone.",
        ]);
        expect(repo.writes).toBe(0);
      }),
    );
  });
});

describe("each route's budget", () => {
  it.effect("a route that spends its budget stops sending, and fails", () => {
    // Every request from the installation fails, so each read retries to its last attempt.
    const repo = new FakeGitHub({ files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } } });
    repo.fault = (call) =>
      call.token === INSTALLATION &&
      call.method === "GET" &&
      call.path.startsWith("/repos/o/r/pulls")
        ? [502, "", "{}"]
        : undefined;
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* passingTime(a.fetch(asUser("GET", "/api/w/1/repos/o/r/config")));
        expect(res.status).toBe(500);
        // The caller's check, then at most the route's budget.
        const after = repo.calls.slice(1);
        expect(after.length).toBeLessThanOrEqual(BUDGETS.repoConfig);
      }),
    );
  });

  it("each budget is twice its route's worst case, room for retries", () => {
    expect(BUDGETS).toEqual({
      repoConfig: 2 * 5,
      proposeRepoConfig: 2 * 58,
      repoSkill: 2 * 3,
      updateRepoSkill: 2 * 38,
      updateRepo: 2 * 67,
    });
  });
});

describe("where the repo routes differ from the Rust on purpose", () => {
  it.effect(
    "set_repo keys a repo by GitHub's id as the caller reads it, in the installation GitHub says holds it",
    () => {
      const a = app({
        seed: {
          listing: [
            { id: 501, full_name: "o/r", private: false },
            { id: 777, full_name: "o/new", private: true },
          ],
          rights: { [USER_GITHUB]: ADMIN },
        },
        github: (call) =>
          call.path === "/repos/o/new/installation"
            ? ok({ id: 1 })
            : call.path === "/repos/o/new"
              ? ok({
                  id: 777,
                  node_id: "R_777",
                  full_name: "o/new",
                  private: true,
                  permissions: ADMIN,
                })
              : github(call),
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const res = yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/new", { enabled: false }));
          expect(res.status).toBe(204);
          const w = yield* Workspaces;
          const state = yield* w.repoState(1, 777);
          expect(Option.map(state, (s) => [s.repo.toString(), s.enabled])).toEqual(
            Option.some(["o/new", Option.some(false)]),
          );
          // A repo the store knows is asked of GitHub all the same, and no installation token
          // is minted for it: the caller's read and the App's say which repository it is.
          const before = a.repo.calls.length;
          expect(
            (yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r", { enabled: true }))).status,
          ).toBe(204);
          expect(a.repo.calls.slice(before).filter((c) => c.token === INSTALLATION)).toEqual([]);
        }),
      );
    },
  );

  it.effect("set_repo writes a renamed repo's row under the name GitHub gives it now", () => {
    // `o/r` is now `o/r2`: GitHub redirects the old name to repo 501, still in installation 1.
    const a = app({
      seed: { rights: { [USER_GITHUB]: ADMIN } },
      github: (call) => (call.path === "/repos/o/r2/installation" ? ok({ id: 1 }) : github(call)),
    });
    a.repo.fault = (call) =>
      call.path === "/repos/o/r" && call.token === USER_GITHUB
        ? [200, "", JSON.stringify({ id: 501, full_name: "o/r2", permissions: ADMIN })]
        : undefined;
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("PUT", "/api/w/1/repos/o/r", { enabled: false }));
        expect(res.status).toBe(204);
        const state = yield* (yield* Workspaces).repoState(1, 501);
        expect(Option.map(state, (s) => [s.repo.toString(), s.enabled])).toEqual(
          Option.some(["o/r2", Option.some(false)]),
        );
      }),
    );
  });

  it.effect("repos lists only what the caller reads: past 5,000 refused, with no count", () => {
    // 5,001 the user reads, of an installation that has more.
    const a = app({
      seed: {
        listing: [
          ...Array.from({ length: 5001 }, (_, i) => ({
            id: 10_000 + i,
            full_name: `o/r${i}`,
            private: false,
          })),
          { id: 1, full_name: "o/x", private: true, unread: true },
        ],
      },
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const before = a.repo.calls.length;
        const res = yield* a.fetch(asUser("GET", "/api/w/1/repos"));
        expect([res.status, res.text]).toEqual([
          409,
          "You can read more than 5000 repos in this workspace: MergeLoop lists at most that many.",
        ]);
        expect(res.text).not.toContain("5001");
        const asked = a.repo.calls.slice(before);
        expect(asked.filter((c) => c.path.startsWith("/installation/"))).toEqual([]);
        expect(asked.every((c) => c.token === USER_GITHUB)).toBe(true);
      }),
    );
  });

  it.effect(
    "repos matches the store's rows by GitHub's id, under the name GitHub gives now",
    () => {
      const a = app({
        seed: { listing: [{ id: 501, full_name: "o/renamed", private: true }] },
        github: (call) =>
          call.path.startsWith("/user/installations/1/repositories")
            ? ok({ total_count: 1, repositories: [{ full_name: "o/renamed" }] })
            : github(call),
      });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          const res = yield* a.fetch(asUser("GET", "/api/w/1/repos"));
          expect(res.text).toBe(
            '[{"repo":"o/renamed","private":true,"on":true,"enabled":null,"has_config":true,"config_error":null}]',
          );
        }),
      );
    },
  );

  it.effect("a view names only MergeLoop's PR: another's from the branch is none", () => {
    const repo = new FakeGitHub({
      branches: { "mergeloop/skill": { files: {}, by: { login: "ada", type: "User" } } },
      pulls: [
        {
          number: 7,
          head: "mergeloop/skill",
          base: "main",
          title: "t",
          body: "b",
          user: { login: "ada", type: "User" },
        },
      ],
    });
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("GET", "/api/w/1/repos/o/r/skill"));
        expect(jsonOf(res).pull_request).toBe(null);
        const write = yield* a.fetch(asUser("POST", "/api/w/1/repos/o/r/skill"));
        expect([write.status, write.text]).toEqual([
          409,
          "A PR from `mergeloop/skill` is open that MergeLoop did not open: MergeLoop leaves it alone.",
        ]);
        expect(repo.writes).toBe(0);
      }),
    );
  });
});

const ADA = { login: "ada", type: "User" } as const;

/** `seed`, then the route as the user; the answer, and the fake to read back. */
const route = (
  seedOf: RepoSeed,
  method: string,
  path: string,
  body?: unknown,
  before: Effect.Effect<void, unknown, Settings | Workspaces> = Effect.void,
) => {
  const repo = new FakeGitHub(seedOf);
  const a = app({ repo });
  return a.run(
    Effect.gen(function* () {
      yield* seed;
      yield* before;
      const from = repo.calls.length;
      const res = yield* a.fetch(asUser(method, path, body));
      return { res, repo, calls: repo.calls.slice(from) };
    }),
  );
};

const nameOf = (s: string) => Option.getOrThrow(RepoName.parse(s));
const REPOS_O_R = nameOf("o/r");
const turnedOff = Effect.flatMap(Workspaces, (w) =>
  w.setEnabled(1, { repoId: 501, name: REPOS_O_R }, Option.some(false), T0),
);

describe("the checks before a write, each its own test", () => {
  it.effect("another's open PR is 409 before GitHub is asked anything as the caller", () =>
    Effect.gen(function* () {
      for (const [branch, path] of [
        ["mergeloop/skill", "/api/w/1/repos/o/r/skill"],
        ["mergeloop/config", "/api/w/1/repos/o/r/update"],
      ] as const) {
        const { res, calls, repo } = yield* route(
          {
            files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
            rights: { [USER_GITHUB]: READ },
            branches: { [branch]: { files: {}, by: ADA } },
            pulls: [{ number: 7, head: branch, base: "main", title: "t", body: "b", user: ADA }],
          },
          "POST",
          path,
        );
        expect([path, res.status]).toEqual([path, 409]);
        expect(calls.filter((c) => c.token === USER_GITHUB && c.path === "/repos/o/r")).toEqual([]);
        expect(repo.writes).toBe(0);
      }
    }),
  );

  it.effect("propose leaves another's queued PR queued, though its file would lose comments", () =>
    Effect.gen(function* () {
      const { res, repo } = yield* route(
        {
          files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
          branches: {
            "mergeloop/config": {
              files: { ".mergeloop/mergeloop.yml": { text: `# Why.\n${OLD_CONFIG}` } },
              by: ADA,
            },
          },
          pulls: [
            {
              number: 7,
              head: "mergeloop/config",
              base: "main",
              title: "t",
              body: "b",
              user: ADA,
              labels: ["mergeloop"],
            },
          ],
        },
        "PUT",
        "/api/w/1/repos/o/r/config",
        SETTINGS,
      );
      expect(res.status).toBe(409);
      expect(repo.shown().pulls[0]?.labels).toEqual(["mergeloop"]);
    }),
  );

  it.effect("update labels no PR of another's that has the update", () =>
    Effect.gen(function* () {
      const s = view(
        JSON.stringify({
          ...SETTINGS,
          batch_size: 8,
          model: "m",
          effort: "medium",
          fix_ci_attempts: 3,
        }),
      );
      const { res, repo } = yield* route(
        {
          files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
          branches: {
            "mergeloop/config": {
              files: { ".mergeloop/mergeloop.yml": { text: RepoConfig.toYaml(s, s) } },
              by: ADA,
            },
          },
          pulls: [
            { number: 7, head: "mergeloop/config", base: "main", title: "t", body: "b", user: ADA },
          ],
        },
        "POST",
        "/api/w/1/repos/o/r/update",
      );
      expect(res.status).toBe(409);
      expect(repo.shown().pulls[0]?.labels).toEqual([]);
    }),
  );

  it.effect("a push check GitHub refuses, 403, is no push", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({ files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } } });
      repo.fault = (c) =>
        c.token === USER_GITHUB && c.method === "GET" && c.path === "/repos/o/r"
          ? [403, "", '{"message":"Resource not accessible"}']
          : undefined;
      const a = app({ repo });
      const res = yield* a.run(
        Effect.andThen(seed, a.fetch(asUser("PUT", "/api/w/1/repos/o/r/config", SETTINGS))),
      );
      expect(res.status).toBe(403);
      expect(repo.writes).toBe(0);
    }),
  );

  it.effect("settings the default branch has already are 409; settings that cannot run 422", () =>
    Effect.gen(function* () {
      const same = RepoConfig.toYaml(view(JSON.stringify(SETTINGS)), INSTANCE);
      const a = yield* route(
        { files: { ".mergeloop/mergeloop.yml": { text: same } } },
        "PUT",
        "/api/w/1/repos/o/r/config",
        SETTINGS,
      );
      expect([a.res.status, a.res.text]).toEqual([409, "`main` already has these settings."]);
      const b = yield* route({}, "PUT", "/api/w/1/repos/o/r/config", {
        ...SETTINGS,
        effort: "turbo",
      });
      expect(b.res.status).toBe(422);
      expect(a.repo.writes + b.repo.writes).toBe(0);
    }),
  );

  it.effect("a file at the old path follows the old label: it is not written", () =>
    Effect.gen(function* () {
      const { res, repo } = yield* route(
        { files: { ".mergepatrol/mergepatrol.yml": { text: "version: 1\n" } } },
        "PUT",
        "/api/w/1/repos/o/r/config",
        { ...SETTINGS, label: "mergepatrol" },
      );
      expect(res.status).toBe(200);
      const file =
        repo.filesOf("mergeloop/config")?.get(".mergepatrol/mergepatrol.yml")?.text ?? "";
      expect(file).toContain("batch_size: 4");
      expect(file).not.toContain("label:");
    }),
  );

  it.effect("the current skill is 409, nothing proposed", () =>
    Effect.gen(function* () {
      const { res, repo } = yield* route(
        {
          files: {
            ".agents/skills/mergeloop/SKILL.md": { text: SKILL },
            ".claude/skills/mergeloop/SKILL.md": { text: SKILL },
          },
        },
        "POST",
        "/api/w/1/repos/o/r/skill",
      );
      expect([res.status, res.text]).toEqual([409, "`main` already has the current skill."]);
      expect(repo.writes).toBe(0);
    }),
  );

  it.effect("a repo turned off: update skips it, propose holds its PR, repos says off", () =>
    Effect.gen(function* () {
      const files = { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } };
      const u = yield* route({ files }, "POST", "/api/w/1/repos/o/r/update", undefined, turnedOff);
      expect(jsonOf(u.res).skipped).toBe("MergeLoop is off on this repo.");
      const p = yield* route({ files }, "PUT", "/api/w/1/repos/o/r/config", SETTINGS, turnedOff);
      expect(jsonOf(p.res)).toMatchObject({ queued: false, note: "This repo does not queue yet." });
      const l = yield* route({}, "GET", "/api/w/1/repos", undefined, turnedOff);
      expect(JSON.parse(l.res.text)).toEqual([
        {
          repo: "o/r",
          private: false,
          on: false,
          enabled: false,
          has_config: true,
          config_error: null,
        },
      ]);
    }),
  );

  it.effect("update leaves an open PR of MergeLoop's that changes the settings, unqueued", () =>
    Effect.gen(function* () {
      const { res, repo } = yield* route(
        {
          files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
          branches: {
            "mergeloop/config": {
              files: { ".mergeloop/mergeloop.yml": { text: "version: 1\nbatch_size: 3\n" } },
              by: BOT,
            },
          },
          pulls: [
            { number: 7, head: "mergeloop/config", base: "main", title: "t", body: "b", user: BOT },
          ],
        },
        "POST",
        "/api/w/1/repos/o/r/update",
      );
      expect((jsonOf(res).pulls as Array<unknown>)[0]).toEqual({
        file: "settings",
        pull_request: { number: 7, url: "https://github.com/o/r/pull/7" },
        queued: false,
        note: "This PR changes the settings, so the update left it as it is.",
      });
      expect(repo.shown().pulls[0]?.labels).toEqual([]);
    }),
  );

  it.effect("the label a PR is queued with is the workspace's, where the file names none", () =>
    Effect.gen(function* () {
      const ship = Effect.flatMap(Settings, (s) =>
        s.set(
          1,
          "repo_defaults",
          RepoConfig.workspaceFromSettings({ ...INSTANCE, label: "ship" }),
          T0,
        ),
      );
      const { repo } = yield* route(
        { files: { ".mergeloop/mergeloop.yml": { text: "version: 1\n" } } },
        "PUT",
        "/api/w/1/repos/o/r/config",
        SETTINGS,
        ship,
      );
      expect(repo.shown().pulls[0]?.labels).toEqual(["ship"]);
    }),
  );

  it.effect("update's push GitHub refuses stays 409: only a failure is 502", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub({ files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } } });
      repo.fault = (c) =>
        c.method === "POST" && c.path === "/repos/o/r/git/refs"
          ? [422, "", '{"message":"Repository rule violations found"}']
          : undefined;
      const a = app({ repo });
      const res = yield* a.run(
        Effect.andThen(seed, a.fetch(asUser("POST", "/api/w/1/repos/o/r/update"))),
      );
      expect([res.status, res.text]).toEqual([
        409,
        "GitHub refused MergeLoop's push: a ruleset or the branch's protection stops it.",
      ]);
    }),
  );

  it.effect(
    "update's rewrite GitHub refuses is 502, saying what failed, not what GitHub said",
    () =>
      Effect.gen(function* () {
        const repo = new FakeGitHub({
          files: { ".mergeloop/mergeloop.yml": { text: OLD_CONFIG } },
        });
        repo.fault = (c) =>
          c.path === "/repos/o/r/git/blobs" ? [422, "", '{"message":"bad blob"}'] : undefined;
        const a = app({ repo });
        const res = yield* a.run(
          Effect.andThen(seed, a.fetch(asUser("POST", "/api/w/1/repos/o/r/update"))),
        );
        expect([res.status, res.text]).toEqual([
          502,
          "GitHub failed while MergeLoop updated the settings PR in o/r.",
        ]);
      }),
  );

  it.effect("a repo of another installation is read and written as that installation", () => {
    const repo = new FakeGitHub();
    const a = app({
      repo,
      github: (call) =>
        call.path.startsWith("/user/installations/2/repositories")
          ? ok({ total_count: 1, repositories: [{ full_name: "o/r" }] })
          : github(call),
    });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(
          req("GET", "/api/w/2/repos/o/r/config", { headers: headersOf("other") }),
        );
        expect(res.status).toBe(200);
        expect(repo.calls.map((c) => c.path)).toContain("/app/installations/2/access_tokens");
        const reads = repo.calls.filter((c) => c.path === "/graphql");
        expect(reads.every((c) => c.token === installationToken(2))).toBe(true);
      }),
    );
  });

  it.effect("repos are listed by name, and found in the store past its first page", () =>
    Effect.gen(function* () {
      const many = Effect.flatMap(Workspaces, (w) =>
        w.replaceHasConfig(
          1,
          [
            ...Array.from({ length: 1000 }, (_, i) => ({
              repoId: 10_000 + i,
              name: nameOf(`o/a${String(i).padStart(4, "0")}`),
            })),
            { repoId: 501, name: REPOS_O_R },
          ],
          T0,
        ),
      );
      const repo = new FakeGitHub({
        listing: [
          { id: 601, full_name: "o/z", private: false },
          { id: 501, full_name: "o/r", private: false },
        ],
      });
      const a = app({
        repo,
        github: (call) =>
          call.path.startsWith("/user/installations/1/repositories")
            ? ok({ total_count: 2, repositories: [{ full_name: "o/z" }, { full_name: "o/r" }] })
            : github(call),
      });
      const res = yield* a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* many;
          return yield* a.fetch(asUser("GET", "/api/w/1/repos"));
        }),
      );
      const list = JSON.parse(res.text) as Array<{ repo: string; on: boolean }>;
      expect(list.map((r) => [r.repo, r.on])).toEqual([
        ["o/r", true],
        ["o/z", false],
      ]);
    }),
  );

  it.effect("a budget stops the request past it, unsent", () =>
    Effect.gen(function* () {
      const repo = new FakeGitHub();
      const a = app({ repo });
      const e = yield* a.run(
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient;
          const token = Redacted.make("ghp_y");
          const r = REPOS_O_R;
          return yield* Effect.flip(
            Effect.forEach([1, 2, 3, 4], () => User.canRead(http, token, r)).pipe(withBudget(3)),
          );
        }),
      );
      expect(e).toMatchObject({ _tag: "GitHubFailed" });
      expect(repo.calls).toHaveLength(3);
    }),
  );
});
