// A malformed request gets the status axum gives it, with axum's prefix: the table of the port's
// differences from the Rust is this file. Each row is a request, as signed in, and the Rust's
// answer: its status and the start of its text (the rest may stay Effect's), or the handler it
// reaches with what it decoded. The Rust's text is axum 0.8.9's (`extract/rejection.rs`, `json.rs`,
// `form.rs`) and the handlers' of `crates/web/src`.
import { describe, expect, it } from "@effect/vitest";
import { OutOfRange } from "@mergeloop/api";
import * as Effect from "effect/Effect";
import { app, session } from "./support.ts";

interface Row {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly contentType?: string;
  readonly body?: string;
  /** The Rust's status and its text's start; or the handler reached, with what it decoded. */
  readonly rust:
    | { readonly status: number; readonly starts: string }
    | {
        readonly reaches: string;
        readonly params?: unknown;
        readonly payload?: unknown;
        readonly query?: unknown;
      };
}

const JSON_TYPE = "application/json";
const R = "/api/w/1/repos/o/r";

const ROWS: ReadonlyArray<Row> = [
  {
    name: "jsonSyntax",
    method: "PUT",
    path: R,
    contentType: JSON_TYPE,
    body: "{",
    rust: { status: 400, starts: "Failed to parse the request body as JSON: " },
  },
  {
    name: "jsonEmptyBody",
    method: "PUT",
    path: R,
    contentType: JSON_TYPE,
    body: "",
    rust: { status: 400, starts: "Failed to parse the request body as JSON: " },
  },
  {
    name: "jsonNoContentType",
    method: "PUT",
    path: R,
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "jsonOtherContentType",
    method: "PUT",
    path: R,
    contentType: "text/plain",
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "jsonSuffixNotApplication",
    method: "PUT",
    path: R,
    contentType: "text/foo+json",
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "jsonSuffixApplication",
    method: "PUT",
    path: R,
    contentType: "application/vnd.x+json; charset=utf-8",
    body: "{}",
    rust: { reaches: "setRepo", payload: {} },
  },
  {
    name: "jsonEmptySubtypeBeforeTheSuffix",
    method: "PUT",
    path: R,
    contentType: "application/+json",
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  // HTTP strips a header value's leading space before either server reads it (`parseMime`'s own
  // test holds what `mime` makes of one).
  {
    name: "jsonLeadingSpaceIsNotSent",
    method: "PUT",
    path: R,
    contentType: " application/json",
    body: "{}",
    rust: { reaches: "setRepo", payload: {} },
  },
  {
    name: "jsonSpaceBeforeTheParameters",
    method: "PUT",
    path: R,
    contentType: "application/json ; charset=utf-8",
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "jsonParameterWithNoValue",
    method: "PUT",
    path: R,
    contentType: "application/json; charset",
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "jsonWithParameters",
    method: "PUT",
    path: R,
    contentType: 'application/json;charset=utf-8; q="a b"',
    body: "{}",
    rust: { reaches: "setRepo", payload: {} },
  },
  {
    name: "formByItsPrefixAsAxumChecks",
    method: "POST",
    path: "/oauth/consent",
    contentType: "application/x-www-form-urlencodedX",
    body: "request=r&decision=allow",
    rust: { reaches: "answer", payload: { request: "r", decision: "allow" } },
  },
  {
    name: "formTypeIsCaseSensitive",
    method: "POST",
    path: "/oauth/consent",
    contentType: "Application/x-www-form-urlencoded",
    body: "request=r&decision=allow",
    rust: {
      status: 415,
      starts: "Form requests must have `Content-Type: application/x-www-form-urlencoded`",
    },
  },
  {
    name: "queryBoolIsTrueOrFalseOnly",
    method: "GET",
    path: "/api/w/1/builds?mine=1",
    rust: { status: 400, starts: "Failed to deserialize query string: " },
  },
  {
    name: "queryBoolZero",
    method: "GET",
    path: "/api/w/1/builds?mine=0",
    rust: { status: 400, starts: "Failed to deserialize query string: " },
  },
  {
    name: "queryI64PastTheSafeIntegersBelow",
    method: "GET",
    path: "/api/w/1/history?days=7&before=-9007199254740993",
    rust: {
      reaches: "history",
      query: { days: 7, before: new OutOfRange({ digits: "-9007199254740993" }) },
    },
  },
  {
    name: "jsonWordInTheSubtypeIsNoSuffix",
    method: "PUT",
    path: R,
    contentType: "application/x-json",
    body: "{}",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "jsonUpperCase",
    method: "PUT",
    path: R,
    contentType: "Application/JSON",
    body: "{}",
    rust: { reaches: "setRepo", payload: {} },
  },
  {
    name: "jsonWrongShape",
    method: "PUT",
    path: R,
    contentType: JSON_TYPE,
    body: '{"enabled":"yes"}',
    rust: { status: 422, starts: "Failed to deserialize the JSON body into the target type: " },
  },
  {
    name: "optionalJsonNoBody",
    method: "POST",
    path: "/api/w/1/builds/claim",
    // `None`, which the Rust reads as the empty `ClaimBuild` (`unwrap_or_default`).
    rust: { reaches: "claimBuild", payload: {} },
  },
  // A web request with a string body says `text/plain`: a content type, and not JSON's.
  {
    name: "optionalJsonOtherContentType",
    method: "POST",
    path: "/api/w/1/builds/claim",
    body: "not json",
    rust: { status: 415, starts: "Expected request with `Content-Type: application/json`" },
  },
  {
    name: "optionalJsonNullBody",
    method: "POST",
    path: "/api/w/1/builds/claim",
    contentType: JSON_TYPE,
    body: "null",
    rust: { status: 422, starts: "Failed to deserialize the JSON body into the target type: " },
  },
  {
    name: "optionalJsonEmptyWithContentType",
    method: "POST",
    path: "/api/w/1/builds/claim",
    contentType: JSON_TYPE,
    body: "",
    rust: { status: 400, starts: "Failed to parse the request body as JSON: " },
  },
  {
    name: "optionalJsonEmptyObject",
    method: "POST",
    path: "/api/w/1/builds/claim",
    contentType: JSON_TYPE,
    body: "{}",
    rust: { reaches: "claimBuild", payload: {} },
  },
  {
    name: "formAsJson",
    method: "POST",
    path: "/oauth/token",
    contentType: JSON_TYPE,
    body: "{}",
    rust: {
      status: 415,
      starts: "Form requests must have `Content-Type: application/x-www-form-urlencoded`",
    },
  },
  {
    name: "formWrongValue",
    method: "POST",
    path: "/oauth/consent",
    contentType: "application/x-www-form-urlencoded",
    body: "request=r&decision=maybe",
    rust: { status: 422, starts: "Failed to deserialize form body: " },
  },
  {
    name: "queryNotANumber",
    method: "GET",
    path: "/api/w/1/history?days=abc",
    rust: { status: 400, starts: "Failed to deserialize query string: " },
  },
  {
    name: "queryStatsOutcome",
    method: "GET",
    path: "/api/w/1/history/stats?days=7&outcome=bogus",
    rust: { status: 400, starts: "Failed to deserialize query string: " },
  },
  {
    name: "queryReviewBefore",
    method: "GET",
    path: "/api/w/1/history/review?days=7&before=x",
    rust: { status: 400, starts: "Failed to deserialize query string: " },
  },
  {
    name: "queryPlusSign",
    method: "GET",
    path: "/api/w/1/history?days=%2B7",
    rust: { reaches: "history", query: { days: 7 } },
  },
  {
    name: "pathNotANumber",
    method: "GET",
    path: "/api/w/abc/lanes",
    rust: { status: 400, starts: "Invalid URL: " },
  },
  {
    name: "pathPastU64",
    method: "GET",
    path: "/api/w/18446744073709551616/lanes",
    rust: { status: 400, starts: "Invalid URL: " },
  },
  {
    name: "pathNegativeZero",
    method: "GET",
    path: "/api/w/-0/lanes",
    rust: { status: 400, starts: "Invalid URL: " },
  },
  {
    name: "pathWorkspaceZero",
    method: "GET",
    path: "/api/w/0/lanes",
    rust: { reaches: "lanes", params: { id: 0 } },
  },
  {
    name: "pathPlusSign",
    method: "GET",
    path: "/api/w/+7/lanes",
    rust: { reaches: "lanes", params: { id: 7 } },
  },
  {
    name: "pathPastTheSafeIntegersNamesNoRecord",
    method: "GET",
    path: "/api/w/9007199254740993/lanes",
    rust: { reaches: "lanes", params: { id: new OutOfRange({ digits: "9007199254740993" }) } },
  },
  {
    name: "pathU64Max",
    method: "GET",
    path: "/api/w/18446744073709551615/lanes",
    rust: { reaches: "lanes", params: { id: new OutOfRange({ digits: "18446744073709551615" }) } },
  },
  {
    name: "pathPrPastU32",
    method: "GET",
    path: `${R}/pulls/4294967296/status`,
    rust: { reaches: "pullStatus", params: { id: 1, owner: "o", name: "r", number: 4294967296 } },
  },
  {
    name: "pathSeatWithAnEncodedSlash",
    method: "DELETE",
    path: "/api/w/1/billing/seats/a%2Fb",
    rust: { reaches: "freeSeat", params: { id: 1, login: "a/b" } },
  },
  {
    name: "pathProviderWithAnEncodedSlash",
    method: "PUT",
    path: "/api/w/1/settings/api-keys/a%2Fb",
    contentType: JSON_TYPE,
    body: '{"value":"k"}',
    rust: { reaches: "setApiKey", params: { id: 1, provider: "a/b" } },
  },
  // Differs in text only: the Rust's handler says `not a repo`; here the path's schema refuses it.
  {
    name: "pathRepoWithAnEncodedSlash",
    method: "GET",
    path: "/api/w/1/repos/a%2Fb/c/config",
    rust: { status: 400, starts: "" },
  },
];

describe("a malformed request is answered as axum answers it", () => {
  for (const row of ROWS) {
    it.effect(row.name, () => {
      const a = app();
      return a.run(
        Effect.gen(function* () {
          yield* session("tok");
          const headers: Record<string, string> = { authorization: "Bearer tok" };
          if (row.contentType !== undefined) headers["content-type"] = row.contentType;
          const res = yield* a.fetch(
            new Request(`http://localhost:8080${row.path}`, {
              method: row.method,
              headers,
              ...(row.body === undefined ? {} : { body: row.body }),
            }),
          );
          if ("status" in row.rust) {
            expect([res.status, res.text.startsWith(row.rust.starts)], res.text).toEqual([
              row.rust.status,
              true,
            ]);
            expect(a.calls).toEqual([]);
            return;
          }
          expect(res.status, res.text).toBe(200);
          expect(a.calls.map((c) => c.endpoint)).toEqual([row.rust.reaches]);
          const call = a.calls[0];
          if ("params" in row.rust) expect(call?.params).toEqual(row.rust.params);
          if ("payload" in row.rust) expect(call?.payload).toEqual(row.rust.payload);
          if ("query" in row.rust) expect(call?.query).toEqual(row.rust.query);
        }),
      );
    });
  }

  it.effect("aJsonIntegerPastTheSafeIntegersIsRefusedHereTheRustTakesIt", () => {
    // Differs, and stays: `JSON.parse` has lost the number before a schema sees it, so a `u64` in
    // a body past 2^53 − 1 is a 422 here, where serde reads it.
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("tok");
        const res = yield* a.fetch(
          new Request("http://localhost:8080/api/w/1/builds/3/heartbeat", {
            method: "POST",
            headers: { authorization: "Bearer tok", "content-type": "application/json" },
            body: '{"claim":9007199254740993}',
          }),
        );
        expect(res.status).toBe(422);
        expect(a.calls).toEqual([]);
      }),
    );
  });

  it.effect("withNoCallerTheCallerIsRefusedFirst", () => {
    // axum runs `Caller` before `Json`: a request with neither is refused for the caller.
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const res = yield* a.fetch(
          new Request(`http://localhost:8080${R}`, { method: "PUT", body: "{" }),
        );
        expect([res.status, res.text]).toEqual([401, "sign in first"]);
      }),
    );
  });
});
