// The shapes, against the Rust's own bytes. `fixtures/bodies.jsonl` holds bodies, queries and
// forms of every route (`fixtures/bodies.py` writes it, says which rest on a Rust test's
// assertions and which on the types alone, and generates the variants of invariant 4);
// `fixtures/serde/` sends each through the Rust's own types, copied from `crates/web/src` by
// `views.ts`, into `fixtures/bodies.rust.jsonl`; `fixtures/regenerate.sh` runs it all. Invariants:
//
// 1. Every route that answers JSON has a body, and every route that takes a body or a query has
//    one the Rust reads.
// 2. A body the Rust writes, the route's schema reads and writes back to the same bytes: field
//    names, order, null against absent, number against string, enum spellings. One difference,
//    marked `differs`: serde writes an integral f64 as `1.0`.
// 3. A request the Rust reads, the route's schema reads; one it refuses, the schema refuses: JSON
//    bodies through serde_json, queries and forms through serde_urlencoded, as axum reads them.
// 4. That holds for every variant generated from a request: each key, at any depth, absent; each
//    JSON value `null`; each query or form value empty. So an `Option` read from a missing key
//    and from `null` alike, as serde reads it, is a rule the walk holds, not a case listed.
// 5. The fixtures cannot drift from the Rust: the copy of its types is what `views.ts` makes of
//    `crates/web/src` now, and every input of the Rust's run matches `inputs.sha256`.
// 6. Each view and request with a binding the dashboard holds (`ui/src/api`, ts-rs's of the
//    Rust's types) has its fields, each optional and nullable as the binding says; the OAuth
//    answers have the keys of the `json!` the Rust writes them with.
import { readdirSync } from "node:fs";
import { describe, expect, it } from "@effect/vitest";
import type * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";
import { routesOf } from "../src/Agent.ts";
import * as ApiViews from "../src/Api/Api.ts";
import * as AuthViews from "../src/Api/Auth.ts";
import * as BillingViews from "../src/Api/Billing.ts";
import * as BuildsViews from "../src/Api/Builds.ts";
import * as ChangelogViews from "../src/Api/Changelog.ts";
import * as NeedViews from "../src/Api/Need.ts";
import * as OAuthViews from "../src/Api/OAuth.ts";
import * as ReviewViews from "../src/Api/Review.ts";
import * as ReviewStatsViews from "../src/Api/ReviewStats.ts";
import * as Views from "../src/Api/Views.ts";
import { RoutesApi } from "../src/Routes.ts";
import * as V1Views from "../src/v1.ts";
import { digest } from "./fixtures/inputs.ts";
import {
  coreTypes,
  derivedCount,
  generate,
  logicalLines,
  typeNames,
} from "./fixtures/serde/views.ts";
import { ROOT, read } from "./rust.ts";

type Part = "success" | "error" | "payload" | "query" | "form";

interface Fixture {
  readonly route: string;
  readonly part: Part;
  readonly type: string;
  readonly evidence: string;
  readonly json: string;
  readonly variant?: string;
  readonly differs?: string;
  readonly rust?: string;
  readonly error?: string;
}

const FIXTURES: ReadonlyArray<Fixture> = read("packages/api/test/fixtures/bodies.rust.jsonl")
  .trim()
  .split("\n")
  .map((l) => JSON.parse(l));

const REQUEST_PARTS = new Set<Part>(["payload", "query", "form"]);

const ROWS = routesOf(RoutesApi);
const routeOf = (e: HttpApiEndpoint.Top) => `${e.method} ${e.path}`;

const schemaOf = (f: Fixture): Schema.Codec<unknown, unknown> => {
  const row = ROWS.find((r) => routeOf(r.endpoint) === f.route);
  if (row === undefined) throw new Error(`no route ${f.route}`);
  const e = row.endpoint;
  const schema =
    f.part === "success"
      ? [...e.success][0]
      : f.part === "error"
        ? [...e.error][0]
        : f.part === "query"
          ? e.query
          : [...e.payload.values()][0]?.schemas[0];
  if (schema === undefined) throw new Error(`${f.route}: no ${f.part} schema`);
  return schema as Schema.Codec<unknown, unknown>;
};

const through = (f: Fixture): string => {
  const schema = schemaOf(f);
  return JSON.stringify(
    Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema)(JSON.parse(f.json))),
  );
};

/** What the route's schema makes of a request: as the server hands it a query, form or body. */
const reads = (f: Fixture): boolean => {
  const input =
    f.part === "payload" ? JSON.parse(f.json) : Object.fromEntries(new URLSearchParams(f.json));
  return Schema.decodeUnknownExit(schemaOf(f))(input)._tag === "Success";
};

const answersJson = (e: HttpApiEndpoint.Top): boolean =>
  [...e.success].some((s) => {
    const ast = s.ast;
    return (
      !HttpApiSchema.isNoContent(ast) && HttpApiSchema.getResponseEncodingSchema(s)._tag === "Json"
    );
  });

const named = (f: Fixture) => `${f.route} ${f.type} ${f.variant ?? ""} ${f.json.slice(0, 80)}`;

describe("bodies", () => {
  it("everyRouteThatAnswersOrTakesJsonHasABody", () => {
    // The probe answers `ok` in the Rust, and MCP's own answer is JSON-RPC (`@mergeloop/mcp`).
    const skip = new Set(["GET /api/health", "POST /mcp"]);
    const read = (route: string, part: Part) =>
      FIXTURES.some((f) => f.route === route && f.part === part && f.error === undefined);
    for (const { endpoint } of ROWS) {
      const route = routeOf(endpoint);
      if (skip.has(route)) continue;
      if (answersJson(endpoint)) expect(read(route, "success"), `${route}: no body`).toBe(true);
      const payload = [...endpoint.payload.values()][0];
      if (payload !== undefined && payload.encoding._tag === "Json") {
        expect(read(route, "payload"), `${route}: no request body`).toBe(true);
      }
      if (payload !== undefined && payload.encoding._tag === "FormUrlEncoded") {
        expect(read(route, "form"), `${route}: no form`).toBe(true);
      }
      if (endpoint.query !== undefined) {
        expect(read(route, "query"), `${route}: no query`).toBe(true);
      }
    }
  });

  it("theRustWroteEveryBodyItReadsBack", () => {
    // Each fixture of a body the Rust writes is the Rust's own bytes.
    for (const f of FIXTURES.filter((f) => !REQUEST_PARTS.has(f.part))) {
      expect(f.error, named(f)).toBeUndefined();
      expect(f.rust, named(f)).toBe(f.json);
    }
  });

  for (const f of FIXTURES.filter((f) => !REQUEST_PARTS.has(f.part))) {
    it(`aBodyTheRustWritesReadsAndWritesBackByteForByte: ${named(f)}`, () => {
      if (f.differs === undefined) {
        expect(through(f)).toBe(f.rust);
      } else {
        expect(through(f)).toBe((f.rust ?? "").replace('"cost_usd":1.0', '"cost_usd":1'));
      }
    });
  }

  it("aRequestGetsTheRustsVerdictAndSoDoesEachOfItsVariants", () => {
    const requests = FIXTURES.filter((f) => REQUEST_PARTS.has(f.part));
    // The generated variants are most of them, and both verdicts occur.
    expect(requests.filter((f) => f.variant !== undefined).length).toBeGreaterThan(300);
    expect(requests.some((f) => f.error === undefined)).toBe(true);
    expect(requests.some((f) => f.error !== undefined)).toBe(true);
    const wrong = requests
      .filter((f) => reads(f) !== (f.error === undefined))
      .map((f) => `${named(f)}: Rust ${f.error ?? "reads it"}`);
    expect(wrong).toEqual([]);
  });
});

describe("the fixtures are the Rust's now", () => {
  it("theCopyOfTheRustsTypesIsWhatTheRustSaysToday", () => {
    // Else run `fixtures/regenerate.sh`.
    expect(read("packages/api/test/fixtures/serde/src/views.rs")).toBe(generate());
  });

  it("theCopyHasEveryTypeTheWebDerivesSerdeFor", () => {
    // An attribute on many lines too: `#[derive(\n  Serialize,\n)]` is one.
    expect(typeNames().length).toBe(derivedCount());
    expect(typeNames().length).toBeGreaterThan(100);
    expect(logicalLines("#[derive(\n    Clone,\n    Serialize,\n)]\npub struct X;")).toEqual([
      "#[derive(Clone, Serialize)]",
      "pub struct X;",
    ]);
  });

  it("theCopySaysWhatTheTypesAreAndNothingElse", () => {
    // No line numbers, comments or blank lines inside an item: what moves around a type is not it.
    const copy = read("packages/api/test/fixtures/serde/src/views.rs");
    expect(copy).not.toMatch(/\.rs:\d+/);
    const comments = copy
      .split("\n")
      .filter((l) => l.startsWith("//") && !l.startsWith("///"))
      .filter((l) => !/^\/\/ \w+\.rs$/.test(l) && !l.startsWith("// Generated"));
    expect(comments).toEqual([]);
    for (const block of coreTypes().trim().split("\n\n")) {
      expect(block.split("\n").filter((l) => l === "" || l.startsWith("//"))).toEqual([]);
    }
  });

  it("theFixtureProgramRunsOnTheWorkspacesSerde", () => {
    // Every package both locks hold, one version: the Rust's serde, not a newer one.
    const versions = (lock: string) =>
      new Map(
        [...lock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]),
      );
    const fixture = versions(read("packages/api/test/fixtures/serde/Cargo.lock"));
    const workspace = versions(read("Cargo.lock"));
    expect(fixture.get("serde")).toBe(workspace.get("serde"));
    expect(fixture.get("serde_json")).toBe(workspace.get("serde_json"));
    for (const [name, version] of fixture) {
      if (workspace.has(name)) expect(version, name).toBe(workspace.get(name));
    }
  });

  it("everyInputOfTheRustsRunIsTheOneItRanOn", () => {
    // Else run `fixtures/regenerate.sh`.
    expect(digest()).toBe(read("packages/api/test/fixtures/inputs.sha256"));
  });
});

/** A binding's fields: name, optional, nullable, and its type's kind. */
type Binding =
  | { readonly kind: "enum"; readonly values: ReadonlyArray<string> }
  | {
      readonly kind: "object";
      readonly fields: ReadonlyArray<{
        readonly name: string;
        readonly optional: boolean;
        readonly nullable: boolean;
        readonly type: string;
      }>;
    };

const BINDINGS = `${ROOT}ui/src/api`;
const BOUND = new Set(readdirSync(BINDINGS).map((f) => f.replace(/\.ts$/, "")));

/** `ui/src/api/<name>.ts`, as ts-rs writes it. */
const binding = (name: string): Binding => {
  const src = read(`ui/src/api/${name}.ts`).replace(/\/\*\*[\s\S]*?\*\//g, "");
  const body = (new RegExp(`export type ${name} = ([\\s\\S]*);`).exec(src)?.[1] ?? "").trim();
  if (!body.startsWith("{")) {
    return { kind: "enum", values: [...body.matchAll(/"([^"]*)"/g)].map((m) => m[1] as string) };
  }
  const fields: Array<{ name: string; optional: boolean; nullable: boolean; type: string }> = [];
  let depth = 0;
  let current = "";
  for (const c of body.slice(1, body.lastIndexOf("}"))) {
    if ("<{(".includes(c)) depth++;
    if (">})".includes(c)) depth--;
    if (c === "," && depth === 0) {
      const m = /^\s*(\w+)(\?)?:\s*([\s\S]*)$/.exec(current);
      if (m !== null) {
        const type = (m[3] as string).trim();
        fields.push({
          name: m[1] as string,
          optional: m[2] === "?",
          nullable: / \| null$/.test(type),
          type: type.replace(/ \| null$/, ""),
        });
      }
      current = "";
    } else {
      current += c;
    }
  }
  return { kind: "object", fields };
};

/** A field's kind, as both sides can say it. */
const kindOfBinding = (type: string): string => {
  if (type === "number" || type === "string" || type === "boolean") return type;
  if (type.startsWith("Array<")) return "array";
  if (type.startsWith('"') || / \| "/.test(type)) return "enum";
  if (BOUND.has(type)) return binding(type).kind === "enum" ? "enum" : "object";
  return "?";
};

const kindOfAst = (ast: SchemaAST.AST): string => {
  if (SchemaAST.isUnion(ast)) {
    const members = ast.types.filter((t) => !SchemaAST.isNull(t) && !SchemaAST.isUndefined(t));
    if (members.every((t) => SchemaAST.isLiteral(t))) {
      return members.some((t) => typeof (t as SchemaAST.Literal).literal === "number")
        ? "number"
        : "enum";
    }
    const kinds = new Set(members.map(kindOfAst));
    return kinds.size === 1 ? ([...kinds][0] as string) : [...kinds].sort().join("|");
  }
  if (SchemaAST.isLiteral(ast)) return "enum";
  if (SchemaAST.isNumber(ast)) return "number";
  if (SchemaAST.isString(ast)) return "string";
  if (SchemaAST.isBoolean(ast)) return "boolean";
  if (SchemaAST.isArrays(ast)) return "array";
  if (SchemaAST.isObjects(ast)) return "object";
  return ast._tag;
};

const MODULES = {
  ApiViews,
  OAuthViews,
  AuthViews,
  BillingViews,
  BuildsViews,
  ChangelogViews,
  NeedViews,
  ReviewViews,
  ReviewStatsViews,
  Views,
  V1Views,
};

/** Every schema the modules export under a name the dashboard has a binding for. */
const BOUND_SCHEMAS = Object.values(MODULES).flatMap((m) =>
  Object.entries(m).flatMap(([name, value]) =>
    BOUND.has(name) && Schema.isSchema(value) ? [{ name, schema: value as Schema.Top }] : [],
  ),
);

/** The request bodies: serde's `Deserialize` only. */
const REQUEST_TYPES = new Set([
  "SetRepo",
  "QueuePull",
  "SetSecret",
  "ClaimBuild",
  "HeartbeatBuild",
  "ReleaseBuild",
  "MintBuildToken",
  "OpenBuildPr",
  "ReportBuild",
  "SetReviewSettings",
  "Unlock",
  "ManifestRequest",
]);

/**
 * The values of a bound enum the TypeScript has and the Rust has not, on purpose, each with why.
 * The binding stays as ts-rs generates it from the Rust; each value here must be in the schema and
 * not in the binding, so the list cannot outlive its reason.
 */
const TYPESCRIPT_ONLY: Readonly<Record<string, ReadonlyArray<string>>> = {
  // A stack another lane holds a PR of waits in its own lane, held, keeping its place. The Rust's
  // lanes ran one job at a time and read the repo again after each, so none waited on another.
  // The Rust only logs a review's post that fails, so no hold says one was given up.
  // The TypeScript's own: a PR held as reviewed for another branch than the one it merges into.
  HoldReasonView: ["other_queue", "review_unposted", "review_retargeted"],
};

/**
 * The fields of a bound view the TypeScript has and the Rust has not, on purpose, each with why.
 * Each is an optional key, absent wherever the Rust's view would be, so a body the Rust writes
 * reads back byte for byte; each must be in the schema and not in the binding.
 */
const TYPESCRIPT_ONLY_FIELDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  // People's replies to a review held by MergeLoop's pace: the Rust read each reply as it came.
  AgentReviewView: ["replies_held"],
};

describe("the TypeScript's own fields", () => {
  it("replies held: a time and one of two reasons, nothing else", () => {
    const ok = (v: unknown) =>
      Schema.decodeUnknownExit(ReviewViews.RepliesHeldView)(v)._tag === "Success";
    for (const reason of ["held", "backed_off"])
      expect(ok({ until: "1970-01-01T00:00:30.000Z", reason }), reason).toBe(true);
    for (const bad of [
      { until: "1970-01-01T00:00:30.000Z", reason: "waiting" },
      { until: 30_000, reason: "held" },
      { reason: "held" },
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
});

describe("bindings", () => {
  it("theBoundSchemasAreMostOfTheDashboards", () => {
    // ts-rs binds what the dashboard reads; the rest are the session's, which auth owns.
    const missing = [...BOUND].filter((b) => !BOUND_SCHEMAS.some((s) => s.name === b)).sort();
    // The session's views are `@mergeloop/auth`'s; the queries' and the bare enums' are inline.
    expect(missing).toEqual([
      "AnalyticsView",
      "AppView",
      "GetBuildTask",
      "ListBuilds",
      "SessionStatus",
      "SessionView",
      "StandingView",
      "TokenScope",
      "UserView",
      "WorkspaceView",
    ]);
  });

  for (const { name, schema } of BOUND_SCHEMAS) {
    it(`eachViewHasItsBindingsFields: ${name}`, () => {
      const b = binding(name);
      const ast = SchemaAST.toEncoded(schema.ast);
      if (b.kind === "enum") {
        expect(SchemaAST.isUnion(ast) || SchemaAST.isLiteral(ast), name).toBe(true);
        const literals = SchemaAST.isUnion(ast)
          ? ast.types.map((t) => (t as SchemaAST.Literal).literal)
          : [(ast as SchemaAST.Literal).literal];
        const ours = TYPESCRIPT_ONLY[name] ?? [];
        for (const v of ours) {
          expect(literals, `${name}: ${v}`).toContain(v);
          expect(b.values, `${name}: ${v}`).not.toContain(v);
        }
        expect(
          literals.filter((l) => !ours.includes(String(l))),
          name,
        ).toEqual(b.values);
        return;
      }
      expect(SchemaAST.isObjects(ast), name).toBe(true);
      const ownFields = TYPESCRIPT_ONLY_FIELDS[name] ?? [];
      const all = (ast as SchemaAST.Objects).propertySignatures;
      for (const f of ownFields) {
        const p = all.find((x) => String(x.name) === f);
        expect(p?.type.context?.isOptional, `${name}.${f} optional`).toBe(true);
        expect(
          b.fields.map((x) => x.name),
          `${name}.${f}`,
        ).not.toContain(f);
      }
      const props = all.filter((p) => !ownFields.includes(String(p.name)));
      expect(props.map((p) => String(p.name)).sort(), name).toEqual(
        b.fields.map((f) => f.name).sort(),
      );
      for (const f of b.fields) {
        const p = props.find((x) => String(x.name) === f.name);
        if (p === undefined) continue;
        const where = `${name}.${f.name}`;
        const optional = p.type.context?.isOptional === true;
        const nullable = SchemaAST.isUnion(p.type) && p.type.types.some((t) => SchemaAST.isNull(t));
        if (REQUEST_TYPES.has(name)) {
          // serde reads an `Option` from a missing key and from `null` both: a request schema
          // takes at least what the dashboard sends.
          if (f.optional) expect(optional, `${where} optional`).toBe(true);
          if (f.nullable) expect(nullable, `${where} nullable`).toBe(true);
        } else {
          expect(optional, `${where} optional`).toBe(f.optional);
          expect(nullable, `${where} nullable`).toBe(f.nullable);
        }
        const kind = kindOfBinding(f.type);
        if (kind === "?" || f.type.includes(" | ")) continue;
        expect(kindOfAst(p.type), where).toBe(kind);
      }
    });
  }
});

/** The keys of each `json!({ ... })` object in `oauth.rs`: the Rust writes its answers with them. */
const OAUTH_JSON: ReadonlyArray<ReadonlyArray<string>> = [
  ...read("crates/web/src/oauth.rs").matchAll(/json!\(\{([\s\S]*?)\}\)/g),
].map((m) => [...(m[1] as string).matchAll(/"(\w+)":/g)].map((k) => k[1] as string).sort());

describe("the OAuth answers", () => {
  for (const [name, schema] of [
    ["ResourceMetadata", OAuthViews.ResourceMetadata],
    ["ServerMetadata", OAuthViews.ServerMetadata],
    ["RegisteredClient", OAuthViews.RegisteredClient],
    ["TokenAnswer", OAuthViews.TokenAnswer],
    ["OAuthError", OAuthViews.OAuthError],
  ] as const) {
    it(`haveTheKeysOfTheRustsJson: ${name}`, () => {
      const ast = SchemaAST.toEncoded(schema.ast) as SchemaAST.Objects;
      const keys = ast.propertySignatures.map((p) => String(p.name));
      // serde_json writes a `json!` object's keys sorted: so does the schema.
      expect(keys).toEqual([...keys].sort());
      expect(OAUTH_JSON).toContainEqual(keys);
    });
  }
});
