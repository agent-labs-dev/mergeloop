// The gate's table of rows, pinned: a row added, removed or widened fails here until this test
// says so. And which rows each kind of job and each publisher phase gets.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import { type Props, ROWS, rowsFor } from "../src/rows.ts";

const props = (p: Partial<Props> = {}): Props => ({
  role: "job",
  key: "job-key",
  nonce: "nonce-1",
  host: "github.com",
  repo: "Owner/Repo",
  agent: true,
  ...p,
});

describe("the table", () => {
  it("is pinned: a row added, removed or widened changes this test", () => {
    const shown = ROWS.map((r) =>
      [
        r.id,
        r.role,
        `${r.scheme}//${r.hosts.join(",")}`,
        r.routes
          .map((route) => {
            const p = route.pattern;
            const path =
              p._tag === "Any"
                ? "*"
                : p._tag === "Prefix"
                  ? `${p.prefix}*`
                  : p._tag === "Exact"
                    ? p.path
                    : p._tag === "OneOf"
                      ? `${p.prefix}{${p.names.join("|")}}`
                      : p._tag === "Git"
                        ? `/{${p.repo}}(.git)?/${p.tail}`
                        : `/repos/{job}/git/{${p.kinds.join("|")}}`;
            const q =
              route.query._tag === "None"
                ? ""
                : route.query._tag === "Any"
                  ? "?*"
                  : `?{${route.query.values.join("|")}}`;
            return `${route.methods.join("|")} ${path}${q}`;
          })
          .join("; "),
        r.agentOnly ? "agent" : "any job",
        r.phases.join("|") || "-",
        r.credential ?? "no token",
        r.scopedNames ? "@scope%2fname" : "",
        r.headers.join(","),
        Object.keys(r.dropped).join(","),
      ].join(" / "),
    );
    expect(shown).toEqual(PINNED);
  });

  it("gives each kind of job and each publisher phase its rows, and no others", () => {
    const ids = (p: Props) => rowsFor(p).map((r) => r.id);
    expect(ids(props({ agent: true }))).toEqual([
      "1",
      "1b",
      "2",
      "3",
      "4",
      "4b",
      "5",
      "6",
      "7",
      "8",
      "9",
      "10",
    ]);
    // A job without an agent, a fork's included: its fetch and its mailbox.
    expect(ids(props({ agent: false }))).toEqual(["1", "9"]);
    expect(ids(props({ role: "publisher", phase: "preparing" }))).toEqual(["P1", "P3", "P4"]);
    expect(ids(props({ role: "publisher", phase: "publishing" }))).toEqual([
      "P1",
      "P3",
      "P4",
      "P5",
    ]);
    expect(ids(props({ role: "publisher", phase: "push", fork: "Forker/Repo-Fork" }))).toEqual([
      "P1",
      "P2",
      "P4",
    ]);
  });

  it("gives every row a reason", () => {
    for (const r of ROWS) expect(r.why.length, r.id).toBeGreaterThan(10);
  });
});

const PINNED: ReadonlyArray<string> = [
  "1 / job / https://github.com / GET /{job}(.git)?/info/refs?{service=git-upload-pack}; POST /{job}(.git)?/git-upload-pack / any job / - / read /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent,content-encoding,content-type,git-protocol / ",
  "1b / job / https://github.com / GET /{other}(.git)?/info/refs?{service=git-upload-pack}; POST /{other}(.git)?/git-upload-pack / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent,content-encoding,content-type,git-protocol / ",
  "2 / job / https://api.github.com / GET *?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "3 / job / https://codeload.github.com,objects.githubusercontent.com,raw.githubusercontent.com,release-assets.githubusercontent.com / GET|HEAD *?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "4 / job / https://registry.npmjs.org,registry.yarnpkg.com / GET|HEAD *?* / agent / - / no token / @scope%2fname / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "4b / job / https://repo.yarnpkg.com,nodejs.org / GET|HEAD *?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "5 / job / https://pypi.org,files.pythonhosted.org / GET|HEAD *?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "6 / job / https://proxy.golang.org,sum.golang.org / GET|HEAD *?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "7 / job / https://storage.googleapis.com / GET /proxy-golang-org-prod/*?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "8 / job / https://index.crates.io,static.crates.io,static.rust-lang.org,crates.io / GET|HEAD *?* / agent / - / no token /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent / ",
  "9 / job / http://job.mergeloop.internal / GET /jobs/self/spec; POST /jobs/self/{done}; POST /jobs/self/files/{result.bundle|result.json|review.json|answer.md} / any job / - / no token /  / accept,content-type,user-agent / ",
  "10 / job / http://models.mergeloop.internal / POST /anthropic/v1/{messages|messages/count_tokens}?{|beta=true}; HEAD /anthropic/api/hello; POST /openai/v1/responses / agent / - / no token /  / accept,content-type,user-agent,accept-encoding,authorization,x-api-key,anthropic-beta,anthropic-dangerous-direct-browser-access,anthropic-version,x-app,x-claude-code-session-id,x-stainless-arch,x-stainless-lang,x-stainless-os,x-stainless-package-version,x-stainless-retry-count,x-stainless-runtime,x-stainless-runtime-version,x-stainless-timeout,originator,session-id,thread-id,x-client-request-id,x-codex-beta-features,x-codex-exclude,x-codex-turn-metadata,x-codex-window-id,x-openai-internal-codex-responses-lite,openai-beta,session_id / connection,content-length,host",
  "P1 / publisher / https://github.com / GET /{job}(.git)?/info/refs?{service=git-upload-pack}; POST /{job}(.git)?/git-upload-pack / any job / preparing|publishing|push / read /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent,content-encoding,content-type,git-protocol / ",
  "P2 / publisher / https://github.com / GET /{fork}(.git)?/info/refs?{service=git-receive-pack}; POST /{fork}(.git)?/git-receive-pack / any job / push / write /  / accept,accept-encoding,accept-language,cache-control,if-modified-since,if-none-match,range,user-agent,content-encoding,content-type,git-protocol / ",
  "P3 / publisher / https://api.github.com / POST /repos/{job}/git/{blobs|trees|commits} / any job / preparing|publishing / write /  / accept,content-type,user-agent,x-github-api-version / ",
  "P4 / publisher / http://job.mergeloop.internal / GET /jobs/self/spec; POST /jobs/self/{done|fetched}; POST /jobs/self/files/{result.json} / any job / preparing|publishing|push / no token /  / accept,content-type,user-agent / ",
  "P5 / publisher / http://artifacts.mergeloop.internal / GET /jobs/self/bundle/{0|1|2|3|4|5|6|7|8|9|10|11|12|13|14|15|16|17|18|19|20|21|22|23|24|25|26|27|28|29|30|31} / any job / publishing / no token /  / accept,user-agent / ",
];

describe("the headers a row keeps", () => {
  const recorded = JSON.parse(
    readFileSync(new URL("./fixtures/cli-headers.json", import.meta.url), "utf8"),
  ) as { requests: Array<{ cli: string; method: string; path: string; headers: Array<string> }> };
  const models = ROWS.find((r) => r.id === "10") as (typeof ROWS)[number];

  it("are, on the models row, every header the CLIs were recorded sending, or one it says why it drops", () => {
    expect(recorded.requests.length).toBeGreaterThan(0);
    const missing = recorded.requests.flatMap((r) =>
      r.headers
        .filter((h) => !models.headers.includes(h) && models.dropped[h] === undefined)
        .map((h) => `${r.cli}: ${h}`),
    );
    expect(missing).toEqual([]);
  });

  it("never include framing or hop-by-hop headers: the platform frames what it sends", () => {
    const framing = [
      "content-length",
      "transfer-encoding",
      "connection",
      "keep-alive",
      "host",
      "te",
      "trailer",
      "upgrade",
      "proxy-connection",
      "proxy-authorization",
    ];
    for (const r of ROWS)
      expect(
        r.headers.filter((h) => framing.includes(h)),
        r.id,
      ).toEqual([]);
  });

  it("drop nothing without a reason", () => {
    for (const r of ROWS)
      for (const [h, why] of Object.entries(r.dropped))
        expect(why.length, `${r.id} ${h}`).toBeGreaterThan(10);
  });
});

describe("the scoped-name exception", () => {
  it("is on the hosts that serve npm's scoped packages, and no other", () => {
    expect(ROWS.filter((r) => r.scopedNames).flatMap((r) => r.hosts)).toEqual([
      "registry.npmjs.org",
      "registry.yarnpkg.com",
    ]);
  });
});
