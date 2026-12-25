// `Installations`, round two of its review: only the calls GitHub documents and the Rust makes,
// by the name a row holds; one unreadable node does not fail the rest; an installation too large
// to read says so with its size; the App says who it is. Not in the Rust suite unless named.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Installations, type ListedRepo } from "../src/installations/Installations.ts";
import { appLayer } from "./support/app.ts";
import { answeredBy, type Call, repo, type Scripted } from "./support/fake.ts";

const TOKEN = "ghs_installation7token";
const MINT: Scripted = [201, "", `{"token":"${TOKEN}","expires_at":"2099-01-01T00:00:00Z"}`];

const installations = (
  answer: (call: Call) => Scripted,
  options?: Parameters<typeof Installations.layerWith>[0],
) => {
  const { http, calls } = answeredBy((call) =>
    call.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(call.path)
      ? MINT
      : answer(call),
  );
  const layer = (
    options === undefined ? Installations.layer : Installations.layerWith(options)
  ).pipe(Layer.provide(appLayer(http)), Layer.provide(http));
  return { layer, calls, lines: () => calls.map((c) => `${c.method} ${c.path}`) };
};

const repoJson = (id: number, name: string, isPrivate = false) =>
  `{"id":${id},"node_id":"R_${id}","full_name":"${name}","private":${isPrivate}}`;

const listed = (id: number, name: string): ListedRepo => ({
  repoId: id,
  nodeId: `R_${id}`,
  name: repo(name),
  private: false,
});

describe("Installations, round two", () => {
  it.effect("theAppSaysWhoItIs", () =>
    Effect.gen(function* () {
      const id = yield* Effect.provide(
        Installations.use((i) => Effect.succeed(i.appId)),
        installations(() => [599, "", ""]).layer,
      );
      expect(id).toBe(42);
    }),
  );

  // Rust: `current_name` reads `GET /repos/{repo}` as the installation, and follows GitHub's
  // redirect for a renamed repository with the token.
  it.effect("aRepositoryIsReadByTheNameItsRowHoldsFollowingARename", () =>
    Effect.gen(function* () {
      const answers: Array<Scripted> = [
        [301, "location: /repositories/5\r\n", "{}"],
        [200, "", repoJson(5, "o/new", true)],
      ];
      const gh = installations(() => answers.shift() ?? [599, "", ""]);
      const found = yield* Effect.provide(
        Installations.use((i) => i.repository(7, repo("o/old"))),
        gh.layer,
      );
      expect(found).toEqual({ repoId: 5, nodeId: "R_5", name: repo("o/new"), private: true });
      const gets = gh.calls.filter((c) => c.method === "GET");
      expect(gets.map((c) => c.path)).toEqual(["/repos/o/old", "/repositories/5"]);
      expect(gets.every((c) => c.token === TOKEN)).toBe(true);
      const nf = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.repository(7, repo("o/old"))),
          installations(() => [404, "", "{}"]).layer,
        ),
      );
      expect(nf._tag).toBe("GitHubNotFound");
    }),
  );

  // Rust: `installation_for` reads `GET /repos/{repo}/installation` as the App.
  it.effect("theInstallationOfARepositoryIsReadByItsNameAsTheApp", () =>
    Effect.gen(function* () {
      const gh = installations(() => [
        200,
        "",
        '{"id":7,"account":{"login":"o","type":"Organization","avatar_url":"https://a/o"},"suspended_at":null}',
      ]);
      const found = yield* Effect.provide(
        Installations.use((i) => i.installationOf(repo("o/a"))),
        gh.layer,
      );
      // The installation as GitHub shows it to the App: a sighting of it, account and all.
      expect(found).toEqual(
        Option.some({
          id: 7,
          account: "o",
          accountType: "Organization",
          avatarUrl: "https://a/o",
          suspended: false,
        }),
      );
      const noAccount = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.installationOf(repo("o/a"))),
          installations(() => [200, "", '{"id":7}']).layer,
        ),
      );
      expect(noAccount._tag).toBe("GitHubFailed");
      expect(gh.lines()).toEqual(["GET /repos/o/a/installation"]);
      expect(gh.calls[0]?.token.split(".")).toHaveLength(3);
      const none = yield* Effect.provide(
        Installations.use((i) => i.installationOf(repo("o/a"))),
        installations(() => [404, "", "{}"]).layer,
      );
      expect(none).toEqual(Option.none());
      const failed = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.installationOf(repo("o/a"))),
          installations(() => [403, "", "{}"]).layer,
        ),
      );
      expect(failed._tag).toBe("GitHubFailed");
    }),
  );

  // One node GitHub will not show (forbidden, SAML, DMCA) is unreadable; the rest are answered.
  it.effect("oneUnreadableNodeLeavesTheRestAnswered", () =>
    Effect.gen(function* () {
      const gh = installations(() => [
        200,
        "",
        JSON.stringify({
          data: {
            nodes: [
              { databaseId: 1, defaultBranchRef: { target: { f0: { oid: "a" }, f1: null } } },
              null,
              null,
              // Shown, with an error on it: what it shows is not to be trusted.
              { databaseId: 4, defaultBranchRef: { target: { f0: { oid: "a" }, f1: null } } },
            ],
          },
          errors: [
            { type: "FORBIDDEN", path: ["nodes", 1], message: "SAML" },
            { type: "NOT_FOUND", path: ["nodes", 2], message: "gone" },
            { type: "FORBIDDEN", path: ["nodes", 3, "defaultBranchRef"], message: "SAML" },
          ],
        }),
      ]);
      const found = yield* Effect.provide(
        Installations.use((i) =>
          i.configured(7, [listed(1, "o/a"), listed(2, "o/b"), listed(3, "o/c"), listed(4, "o/d")]),
        ),
        gh.layer,
      );
      expect([...found.withConfig]).toEqual([1]);
      expect([...found.unreadable]).toEqual([2, 4]);
      expect([...found.missing]).toEqual([3]);
      // An error that names no node fails the query.
      const whole = installations(() => [
        200,
        "",
        JSON.stringify({ data: null, errors: [{ type: "INTERNAL", message: "x" }] }),
      ]);
      const e = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.configured(7, [listed(1, "o/a")])),
          whole.layer,
        ),
      );
      expect(e._tag).toBe("GitHubFailed");
    }),
  );

  // Larger than one read takes: said at the first page, with its size, never read in part.
  it.effect("anInstallationTooLargeToReadSaysSoWithItsSize", () =>
    Effect.gen(function* () {
      const gh = installations(
        () => [
          200,
          "",
          `{"total_count":7,"repositories":[${repoJson(1, "o/a")},${repoJson(2, "o/b")}]}`,
        ],
        { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 },
      );
      const listing = yield* Effect.provide(
        Installations.use((i) => i.repositories(7)),
        gh.layer,
      );
      expect(listing).toEqual({ _tag: "TooLarge", total: 7 });
      expect(gh.lines()).toEqual([
        "POST /app/installations/7/access_tokens",
        "GET /installation/repositories?per_page=2&page=1",
      ]);
    }),
  );

  it.effect("aListingSaysHowManyPagesItTook", () =>
    Effect.gen(function* () {
      const gh = installations(
        (c) =>
          c.path.endsWith("page=1")
            ? [
                200,
                "",
                `{"total_count":3,"repositories":[${repoJson(1, "o/a")},${repoJson(2, "o/b")}]}`,
              ]
            : [200, "", `{"total_count":3,"repositories":[${repoJson(3, "o/c")}]}`],
        { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 },
      );
      const listing = yield* Effect.provide(
        Installations.use((i) => i.repositories(7)),
        gh.layer,
      );
      expect(listing._tag === "Listed" && listing.pages).toBe(2);
      expect(listing._tag === "Listed" && listing.repos.map((r) => r.repoId)).toEqual([1, 2, 3]);
    }),
  );

  // Round three: a null node GitHub says nothing of is unknown; an error past the chunk fails
  // it; a name shown twice fails the listing.
  it.effect("aNullNodeWithNoErrorIsUnknownAndAnErrorPastTheChunkFailsIt", () =>
    Effect.gen(function* () {
      const gh = installations(() => [200, "", JSON.stringify({ data: { nodes: [null] } })]);
      const found = yield* Effect.provide(
        Installations.use((i) => i.configured(7, [listed(1, "o/a")])),
        gh.layer,
      );
      expect([...found.unreadable]).toEqual([1]);
      expect([...found.missing]).toEqual([]);
      const past = installations(() => [
        200,
        "",
        JSON.stringify({
          data: { nodes: [null] },
          errors: [{ type: "FORBIDDEN", path: ["nodes", 1], message: "x" }],
        }),
      ]);
      const e = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.configured(7, [listed(1, "o/a")])),
          past.layer,
        ),
      );
      expect(e._tag).toBe("GitHubFailed");
    }),
  );

  it.effect("aListingThatShowsANameTwiceFails", () =>
    Effect.gen(function* () {
      const gh = installations(
        (c) =>
          c.path.endsWith("page=1")
            ? [
                200,
                "",
                `{"total_count":3,"repositories":[${repoJson(1, "o/a")},${repoJson(2, "o/b")}]}`,
              ]
            : [200, "", `{"total_count":3,"repositories":[${repoJson(3, "o/a")}]}`],
        { perPage: 2, maxListingPages: 3, configPerQuery: 2, appPerPage: 2 },
      );
      const e = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.repositories(7)),
          gh.layer,
        ),
      );
      expect(e._tag === "GitHubFailed" && e.reason).toContain("o/a twice");
    }),
  );
});
