// `Installations`: what discovery reads. Ported from `an_old_name_answers_with_the_name_github_uses_now`
// and `an_old_name_follows_github_s_redirect_with_the_token` in `crates/github/src/app.rs`, read
// by id now; the rest are not in the Rust suite and say what they hold.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { countRequests } from "../src/http/RequestCount.ts";
import {
  CONFIG_PER_QUERY,
  CONFIGURED,
  Installations,
  type ListedRepo,
  MAX_LISTING_PAGES,
} from "../src/installations/Installations.ts";
import { appLayer } from "./support/app.ts";
import { answeredBy, type Call, repo, type Scripted } from "./support/fake.ts";

const TOKEN = "ghs_installation7token";
const MINT: Scripted = [201, "", `{"token":"${TOKEN}","expires_at":"2099-01-01T00:00:00Z"}`];

/** `Installations` over a GitHub that answers as `answer` says, minting tokens for any installation. */
const installations = (answer: (call: Call) => Scripted) => {
  const { http, calls } = answeredBy((call) =>
    call.method === "POST" && /^\/app\/installations\/\d+\/access_tokens$/.test(call.path)
      ? MINT
      : answer(call),
  );
  const layer = Installations.layer.pipe(Layer.provide(appLayer(http)), Layer.provide(http));
  return { layer, calls, lines: () => calls.map((c) => `${c.method} ${c.path}`) };
};

const isJwt = (c: Call) => c.token.split(".").length === 3;

const install = (id: number, suspended = false) =>
  `{"id":${id},"account":{"login":"o${id}","type":"Organization","avatar_url":"https://a/${id}"},"suspended_at":${suspended ? '"2026-01-01T00:00:00Z"' : "null"}}`;

const repoJson = (id: number, name: string, isPrivate = false) =>
  `{"id":${id},"node_id":"R_${id}","full_name":"${name}","private":${isPrivate}}`;

const listed = (id: number, name: string): ListedRepo => ({
  repoId: id,
  nodeId: `R_${id}`,
  name: repo(name),
  private: false,
});

const listingPage = (total: number, ids: ReadonlyArray<number>) =>
  `{"total_count":${total},"repositories":[${ids.map((i) => repoJson(i, `o/r${i}`)).join(",")}]}`;

const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

describe("Installations", () => {
  it.effect("aPageListsTheAppsInstallationsSuspendedOnesTooAsTheApp", () =>
    Effect.gen(function* () {
      const gh = installations(() => [200, "", `[${install(1)},${install(2, true)}]`]);
      const page = yield* Effect.provide(
        Installations.use((i) => i.page(1)),
        gh.layer,
      );
      expect(page.last).toBe(true);
      expect(page.installations).toEqual([
        {
          id: 1,
          account: "o1",
          accountType: "Organization",
          avatarUrl: "https://a/1",
          suspended: false,
        },
        {
          id: 2,
          account: "o2",
          accountType: "Organization",
          avatarUrl: "https://a/2",
          suspended: true,
        },
      ]);
      expect(gh.lines()).toEqual(["GET /app/installations?per_page=100&page=1"]);
      expect(gh.calls.every(isJwt)).toBe(true);
    }),
  );

  it.effect("aFullPageIsNotTheLastAndARowWithoutItsAccountFails", () =>
    Effect.gen(function* () {
      const full = installations(() => [
        200,
        "",
        `[${range(1, 100)
          .map((i) => install(i))
          .join(",")}]`,
      ]);
      const page = yield* Effect.provide(
        Installations.use((i) => i.page(3)),
        full.layer,
      );
      expect(page.last).toBe(false);
      expect(page.installations).toHaveLength(100);
      expect(full.lines()).toEqual(["GET /app/installations?per_page=100&page=3"]);
      const bad = installations(() => [200, "", '[{"id":1,"account":null}]']);
      const e = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.page(1)),
          bad.layer,
        ),
      );
      expect(e._tag).toBe("GitHubFailed");
      const notList = installations(() => [200, "", "{}"]);
      expect(
        (yield* Effect.flip(
          Effect.provide(
            Installations.use((i) => i.page(1)),
            notList.layer,
          ),
        ))._tag,
      ).toBe("GitHubFailed");
    }),
  );

  // The one answer that says an installation is gone: 404, as the App. Each neighbour is not.
  it.effect("anInstallationIsNoneOnlyOnA404AsTheApp", () =>
    Effect.gen(function* () {
      const read = (answer: Scripted) =>
        Effect.provide(
          Installations.use((i) => i.installation(7)),
          installations(() => answer).layer,
        );
      expect(yield* read([404, "", '{"message":"Not Found"}'])).toEqual(Option.none());
      expect(yield* read([200, "", install(7, true)])).toEqual(
        Option.some({
          id: 7,
          account: "o7",
          accountType: "Organization",
          avatarUrl: "https://a/7",
          suspended: true,
        }),
      );
      expect((yield* Effect.flip(read([403, "", '{"message":"Forbidden"}'])))._tag).toBe(
        "GitHubFailed",
      );
      expect((yield* Effect.flip(read([401, "", "{}"])))._tag).toBe("GitHubFailed");
      expect((yield* Effect.flip(read([410, "", "{}"])))._tag).toBe("GitHubFailed");
      expect((yield* Effect.flip(read([429, "retry-after: 60\r\n", "{}"])))._tag).toBe(
        "GitHubRateLimited",
      );
      expect(
        (yield* Effect.flip(
          read([403, "x-ratelimit-remaining: 0\r\nx-ratelimit-reset: 9\r\n", "{}"]),
        ))._tag,
      ).toBe("GitHubRateLimited");
      // Another installation's answer is none of this one's.
      expect((yield* Effect.flip(read([200, "", install(8)])))._tag).toBe("GitHubFailed");
      const gh = installations(() => [503, "", "{}"]);
      const fiber = yield* Effect.forkChild(
        Effect.flip(
          Effect.provide(
            Installations.use((i) => i.installation(7)),
            gh.layer,
          ),
        ),
      );
      // Each attempt signs a fresh JWT, which WebCrypto does on the event loop: wait for it.
      for (const [secs, sent] of [
        [1, 1],
        [2, 2],
        [4, 3],
        [8, 4],
      ] as const) {
        while (gh.calls.length < sent)
          yield* Effect.promise(() => new Promise((r) => setImmediate(r)));
        yield* TestClock.adjust(`${secs} seconds`);
      }
      expect((yield* Fiber.join(fiber))._tag).toBe("GitHubFailed");
      expect(gh.lines()).toEqual(Array(5).fill("GET /app/installations/7"));
      expect(gh.calls.every(isJwt)).toBe(true);
    }),
  );

  it.effect("theInstallationOfARepositoryIsReadByItsIdAsTheApp", () =>
    Effect.gen(function* () {
      const read = (answer: Scripted) => {
        const gh = installations(() => answer);
        return Effect.map(
          Effect.provide(
            Installations.use((i) => i.installationOf(42)),
            gh.layer,
          ),
          (found) => [found, gh] as const,
        );
      };
      const [found, gh] = yield* read([200, "", '{"id":7,"account":{"login":"o"}}']);
      expect(found).toEqual(Option.some(7));
      expect(gh.lines()).toEqual(["GET /repositories/42/installation"]);
      expect(gh.calls.every(isJwt)).toBe(true);
      expect((yield* read([404, "", "{}"]))[0]).toEqual(Option.none());
      expect((yield* Effect.flip(read([200, "", "{}"])))._tag).toBe("GitHubFailed");
      expect((yield* Effect.flip(read([403, "", "{}"])))._tag).toBe("GitHubFailed");
    }),
  );

  // Rust: `an_old_name_answers_with_the_name_github_uses_now`, by id: the name GitHub uses now,
  // not found, and an error.
  it.effect("anOldNameAnswersWithTheNameGithubUsesNow", () =>
    Effect.gen(function* () {
      const answers: Array<Scripted> = [
        [200, "", repoJson(1, "o/new", true)],
        [404, "", '{"message":"Not Found"}'],
        ...Array.from({ length: 5 }, (): Scripted => [500, "", "{}"]),
      ];
      const gh = installations(() => answers.shift() ?? [599, "", ""]);
      const read = Installations.use((i) => i.repository(7, 1));
      yield* Effect.gen(function* () {
        expect(yield* read).toEqual({
          repoId: 1,
          nodeId: "R_1",
          name: repo("o/new"),
          private: true,
        });
        expect((yield* Effect.flip(read))._tag).toBe("GitHubNotFound");
        const fiber = yield* Effect.forkChild(Effect.flip(read));
        for (const secs of [1, 2, 4, 8]) yield* TestClock.adjust(`${secs} seconds`);
        expect((yield* Fiber.join(fiber))._tag).toBe("GitHubFailed");
      }).pipe(Effect.provide(gh.layer));
      // One token for the installation, kept; the reads carry it.
      expect(gh.lines().filter((l) => l.startsWith("POST"))).toEqual([
        "POST /app/installations/7/access_tokens",
      ]);
      expect(gh.calls.filter((c) => c.method === "GET").every((c) => c.token === TOKEN)).toBe(true);
    }),
  );

  // Rust: `an_old_name_follows_github_s_redirect_with_the_token`.
  it.effect("anOldNameFollowsGithubsRedirectWithTheToken", () =>
    Effect.gen(function* () {
      const answers: Array<Scripted> = [
        [301, "location: /repositories/1\r\n", "{}"],
        [200, "", repoJson(1, "o/new")],
      ];
      const gh = installations(() => answers.shift() ?? [599, "", ""]);
      const found = yield* Effect.provide(
        Installations.use((i) => i.repository(7, 1)),
        gh.layer,
      );
      expect(found.name.toString()).toBe("o/new");
      const gets = gh.calls.filter((c) => c.method === "GET");
      expect(gets.map((c) => c.path)).toEqual(["/repositories/1", "/repositories/1"]);
      expect(gets[1]?.token).toBe(TOKEN);
    }),
  );

  it.effect("aRepositoryReadThatAnswersForAnotherIdOrWithoutItsFieldsFails", () =>
    Effect.gen(function* () {
      const read = (body: string) =>
        Effect.flip(
          Effect.provide(
            Installations.use((i) => i.repository(7, 1)),
            installations(() => [200, "", body]).layer,
          ),
        );
      expect((yield* read(repoJson(2, "o/a")))._tag).toBe("GitHubFailed");
      expect((yield* read('{"id":1,"node_id":"R_1","full_name":"o/a"}'))._tag).toBe("GitHubFailed");
      expect((yield* read(repoJson(1, "not a name")))._tag).toBe("GitHubFailed");
      expect((yield* read('{"id":1,"full_name":"o/a","private":false}'))._tag).toBe("GitHubFailed");
    }),
  );

  it.effect("theRepositoriesAreReadWholeWithTheInstallationsToken", () =>
    Effect.gen(function* () {
      const gh = installations((c) =>
        c.path.endsWith("page=1")
          ? [200, "", listingPage(150, range(1, 100))]
          : [200, "", listingPage(150, range(101, 50))],
      );
      const [repos, requests] = yield* Effect.provide(
        countRequests(Installations.use((i) => i.repositories(7))),
        gh.layer,
      );
      expect(repos.map((r) => r.repoId)).toEqual(range(1, 150));
      expect(repos[0]).toEqual(listed(1, "o/r1"));
      expect(gh.lines()).toEqual([
        "POST /app/installations/7/access_tokens",
        "GET /installation/repositories?per_page=100&page=1",
        "GET /installation/repositories?per_page=100&page=2",
      ]);
      expect(requests).toBe(3);
      expect(gh.calls[1]?.token).toBe(TOKEN);
    }),
  );

  // A listing that is not whole is no listing: discovery retires what it lacks.
  it.effect("aListingThatIsNotWholeFails", () =>
    Effect.gen(function* () {
      const read = (answer: (c: Call) => Scripted) =>
        Effect.flip(
          Effect.provide(
            Installations.use((i) => i.repositories(7)),
            installations(answer).layer,
          ),
        );
      const pages =
        (first: string, second: string) =>
        (c: Call): Scripted =>
          c.path.endsWith("page=1") ? [200, "", first] : [200, "", second];
      // The total changed between pages.
      expect(
        (yield* read(pages(listingPage(150, range(1, 100)), listingPage(149, range(101, 49)))))
          ._tag,
      ).toBe("GitHubFailed");
      // A repository came twice, as when one shifted back across a page.
      expect(
        (yield* read(pages(listingPage(150, range(1, 100)), listingPage(150, range(100, 50)))))
          ._tag,
      ).toBe("GitHubFailed");
      // A short page before the total: it fails there, reading no page past it.
      const short = installations((c) =>
        c.path.endsWith("page=1")
          ? [200, "", listingPage(150, range(1, 100))]
          : c.path.endsWith("page=2")
            ? [200, "", listingPage(150, range(101, 40))]
            : [200, "", listingPage(150, [])],
      );
      expect(
        (yield* Effect.flip(
          Effect.provide(
            Installations.use((i) => i.repositories(7)),
            short.layer,
          ),
        ))._tag,
      ).toBe("GitHubFailed");
      expect(short.calls.filter((c) => c.method === "GET")).toHaveLength(2);
      // More than the total.
      expect((yield* read(pages(listingPage(1, range(1, 2)), "")))._tag).toBe("GitHubFailed");
      // No total.
      expect((yield* read(pages('{"repositories":[]}', "")))._tag).toBe("GitHubFailed");
      // Past the page cap.
      const capped = installations((c) => {
        const page = Number(/&page=(\d+)/.exec(c.path)?.[1]);
        return [
          200,
          "",
          listingPage(100 * (MAX_LISTING_PAGES + 1), range(100 * (page - 1) + 1, 100)),
        ];
      });
      const e = yield* Effect.flip(
        Effect.provide(
          Installations.use((i) => i.repositories(7)),
          capped.layer,
        ),
      );
      expect(e._tag === "GitHubFailed" && e.reason).toContain("more than 50 pages");
      expect(capped.calls.filter((c) => c.method === "GET")).toHaveLength(MAX_LISTING_PAGES);
    }),
  );

  it.effect("anEmptyInstallationIsOneRequest", () =>
    Effect.gen(function* () {
      const gh = installations(() => [200, "", listingPage(0, [])]);
      const repos = yield* Effect.provide(
        Installations.use((i) => i.repositories(7)),
        gh.layer,
      );
      expect(repos).toEqual([]);
      expect(gh.lines()).toHaveLength(2);
    }),
  );

  it.effect("configuredReadsEveryConfigPathByNodeIdAndSaysWhatIsMissing", () =>
    Effect.gen(function* () {
      const queries: Array<{ query: string; variables: Record<string, unknown> }> = [];
      const gh = installations((c) => {
        queries.push(JSON.parse(c.body));
        return [
          200,
          "",
          JSON.stringify({
            data: {
              nodes: [
                { databaseId: 1, defaultBranchRef: { target: { f0: { oid: "a" }, f1: null } } },
                { databaseId: 2, defaultBranchRef: { target: { f0: null, f1: { oid: "b" } } } },
                { databaseId: 3, defaultBranchRef: { target: { f0: null, f1: null } } },
                { databaseId: 4, defaultBranchRef: null },
                null,
              ],
            },
            errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }],
          }),
        ];
      });
      const found = yield* Effect.provide(
        Installations.use((i) =>
          i.configured(
            7,
            [1, 2, 3, 4, 5].map((n) => listed(n, `o/r${n}`)),
          ),
        ),
        gh.layer,
      );
      expect([...found.withConfig]).toEqual([1, 2]);
      expect([...found.missing]).toEqual([5]);
      expect(queries).toHaveLength(1);
      expect(queries[0]?.query).toContain("nodes(ids: $ids)");
      expect(queries[0]?.variables).toEqual({
        ids: ["R_1", "R_2", "R_3", "R_4", "R_5"],
        p0: ".mergeloop/mergeloop.yml",
        p1: ".mergepatrol/mergepatrol.yml",
      });
      expect(gh.calls.find((c) => c.path === "/graphql")?.token).toBe(TOKEN);
      expect(CONFIGURED).toContain("f1: file(path: $p1)");
    }),
  );

  it.effect("configuredAsksFiftyAQueryAndNothingForNone", () =>
    Effect.gen(function* () {
      const sizes: Array<number> = [];
      const gh = installations((c) => {
        const ids = (JSON.parse(c.body) as { variables: { ids: Array<string> } }).variables.ids;
        sizes.push(ids.length);
        return [
          200,
          "",
          JSON.stringify({
            data: {
              nodes: ids.map((id) => ({
                databaseId: Number(id.slice(2)),
                defaultBranchRef: { target: { f0: null, f1: null } },
              })),
            },
          }),
        ];
      });
      const [none, zero] = yield* Effect.provide(
        countRequests(Installations.use((i) => i.configured(7, []))),
        gh.layer,
      );
      expect(none.withConfig.size + none.missing.size).toBe(0);
      expect(zero).toBe(0);
      const [, requests] = yield* Effect.provide(
        countRequests(
          Installations.use((i) =>
            i.configured(
              7,
              range(1, 120).map((n) => listed(n, `o/r${n}`)),
            ),
          ),
        ),
        gh.layer,
      );
      expect(sizes).toEqual([CONFIG_PER_QUERY, CONFIG_PER_QUERY, 20]);
      expect(requests).toBe(4);
    }),
  );

  it.effect("aNodeThatAnswersForAnotherRepositoryOrAShortListFails", () =>
    Effect.gen(function* () {
      const read = (nodes: ReadonlyArray<unknown>) =>
        Effect.flip(
          Effect.provide(
            Installations.use((i) => i.configured(7, [listed(1, "o/a"), listed(2, "o/b")])),
            installations(() => [200, "", JSON.stringify({ data: { nodes } })]).layer,
          ),
        );
      expect(
        (yield* read([
          { databaseId: 2, defaultBranchRef: null },
          { databaseId: 1, defaultBranchRef: null },
        ]))._tag,
      ).toBe("GitHubFailed");
      expect((yield* read([{ databaseId: 1, defaultBranchRef: null }]))._tag).toBe("GitHubFailed");
    }),
  );

  // Not in the Rust suite: the worst case of one installation's whole read, as the header says.
  it.effect("anInstallationsWholeReadCostsWhatTheHeaderSays", () =>
    Effect.gen(function* () {
      const gh = installations((c) => {
        if (c.path === "/app/installations/7") return [200, "", install(7)];
        if (c.path === "/graphql") {
          const ids = (JSON.parse(c.body) as { variables: { ids: Array<string> } }).variables.ids;
          return [
            200,
            "",
            JSON.stringify({
              data: {
                nodes: ids.map((id) => ({
                  databaseId: Number(id.slice(2)),
                  defaultBranchRef: null,
                })),
              },
            }),
          ];
        }
        const page = Number(/&page=(\d+)/.exec(c.path)?.[1]);
        return [200, "", listingPage(5000, range(100 * (page - 1) + 1, 100))];
      });
      const [, requests] = yield* Effect.provide(
        countRequests(
          Installations.use((i) =>
            Effect.gen(function* () {
              yield* i.installation(7);
              const repos = yield* i.repositories(7);
              return yield* i.configured(7, repos);
            }),
          ),
        ),
        gh.layer,
      );
      expect(requests).toBe(1 + 1 + MAX_LISTING_PAGES + 5000 / CONFIG_PER_QUERY);
    }),
  );
});
