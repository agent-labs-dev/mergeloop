// The closed shape of what the pinned CLIs send, derived from the recordings (`recordings/`):
// every route, header, field and tool they were seen to send, and nothing else. The proxy checks
// each request against it; a request with anything the recordings never showed is refused.
//
// A shape is what was seen at a place in a request, kept per kind of value:
// - an object, by the keys seen on it. One whose `type` is a string is split by that value, so a
//   key seen on one variant (a `thinking` block's `signature`) is not allowed on another;
// - an array, by the shape of its items;
// - a string, as free text, or, at a key whose values say what the request does (`ENUM_KEYS`),
//   as the values seen there;
// - a boolean, as the values seen; a number; null;
// - opaque (`OPAQUE`): what a model wrote and the CLI echoes back, such as a tool call's
//   arguments, any JSON.
// Headers are kept per route by name; a header whose value says what the request asks for
// (`VALUE_HEADERS`) by its values too, a comma-separated one (`LIST_HEADERS`) by each item.

import shapesJson from "./shapes.json" with { type: "json" };

/** Keys whose string values are what the request does: each value seen, and no other. */
export const ENUM_KEYS: ReadonlySet<string> = new Set([
  "type",
  "role",
  "name",
  "effort",
  "status",
  "ttl",
  "display",
  "verbosity",
  "context",
  "keep",
  "tool_choice",
  "media_type",
  // An image's detail sets what it bills (`original` keeps its full size): only those seen.
  "detail",
  "summary",
  "syntax",
  "$schema",
]);

/** Arrays whose string items are what the request asks for: each value seen, and no other. */
export const ENUM_ARRAY_KEYS: ReadonlySet<string> = new Set(["include", "required", "enum"]);

/**
 * Keys, of an object of a given `type`, whose value is what the model wrote, echoed back as the
 * CLI received it: a Messages tool call's arguments. Any JSON, bounded only by the body's size.
 */
export const OPAQUE: ReadonlySet<string> = new Set(["tool_use.input"]);

/** Request headers that are the connection's, not the request's: the proxy sets its own. */
export const TRANSPORT_HEADERS: ReadonlySet<string> = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
]);

/** Headers whose values say what the request asks for: each value seen, and no other. */
export const VALUE_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "content-type",
  "anthropic-version",
  "anthropic-dangerous-direct-browser-access",
  "x-app",
  "x-stainless-lang",
  "x-stainless-runtime",
  "x-stainless-package-version",
  "x-stainless-timeout",
  "x-openai-internal-codex-responses-lite",
  "originator",
]);

/** Comma-separated headers whose every item says what the request asks for. */
export const LIST_HEADERS: ReadonlySet<string> = new Set([
  "anthropic-beta",
  "x-codex-beta-features",
]);

/** What was seen at one place. */
export interface Shape {
  /** Free text: no values listed. Or the values seen, sorted. */
  string?: true | ReadonlyArray<string>;
  number?: true;
  boolean?: ReadonlyArray<boolean>;
  null?: true;
  array?: Shape;
  /** An object without a string `type`: its keys. */
  object?: Readonly<Record<string, Shape>>;
  /** Objects with a string `type`: each type's keys, `type` included. */
  typed?: Readonly<Record<string, Readonly<Record<string, Shape>>>>;
  opaque?: true;
}

/** A route's requests. */
export interface RouteShape {
  /** The query strings seen, `""` for none. */
  readonly queries: ReadonlyArray<string>;
  /** Each header seen, by lower-case name: its values where kept (`VALUE_HEADERS`, `LIST_HEADERS`). */
  readonly headers: Readonly<Record<string, true | ReadonlyArray<string>>>;
  /** The body's shape; none for a request without one. */
  readonly body?: Shape;
}

/** Every route seen, by `METHOD /path`. */
export type Shapes = Readonly<Record<string, RouteShape>>;

/** The closed shape of every route the proxy serves, as recorded (`shapes.json`). */
export const SHAPES: Shapes = shapesJson as unknown as Shapes;

/** A request as recorded. */
export interface Recorded {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

type Json = null | boolean | number | string | ReadonlyArray<Json> | { readonly [k: string]: Json };

const sorted = <A>(xs: Iterable<A>): Array<A> => [...new Set(xs)].sort();

/** `value`, seen at `key` of an object of type `owner`, merged into `into`. */
const observe = (into: Shape, key: string, value: Json, owner = ""): Shape => {
  if (OPAQUE.has(`${owner}.${key}`)) return { ...into, opaque: true };
  if (value === null) return { ...into, null: true };
  if (typeof value === "boolean")
    return { ...into, boolean: sorted([...(into.boolean ?? []), value]) };
  if (typeof value === "number") return { ...into, number: true };
  if (typeof value === "string") {
    if (!ENUM_KEYS.has(key) || into.string === true) return { ...into, string: true };
    return { ...into, string: sorted([...(into.string ?? []), value]) };
  }
  if (Array.isArray(value)) {
    let item: Shape = into.array ?? {};
    for (const v of value as ReadonlyArray<Json>) {
      item =
        ENUM_ARRAY_KEYS.has(key) && typeof v === "string"
          ? { ...item, string: item.string === true ? true : sorted([...(item.string ?? []), v]) }
          : observe(item, key, v);
    }
    return { ...into, array: item };
  }
  const obj = value as { readonly [k: string]: Json };
  const t = obj.type;
  const kind = typeof t === "string" ? t : "";
  const merge = (keys: Readonly<Record<string, Shape>> | undefined) => {
    const out: Record<string, Shape> = { ...(keys ?? {}) };
    for (const [k, v] of Object.entries(obj)) out[k] = observe(out[k] ?? {}, k, v, kind);
    return out;
  };
  if (typeof t === "string") {
    const typed = { ...(into.typed ?? {}) };
    typed[t] = merge(typed[t]);
    return { ...into, typed };
  }
  return { ...into, object: merge(into.object) };
};

/** `METHOD /path` of a request, and its query. */
export const routeOf = (
  method: string,
  path: string,
): { readonly route: string; readonly query: string } => {
  const q = path.indexOf("?");
  return {
    route: `${method} ${q < 0 ? path : path.slice(0, q)}`,
    query: q < 0 ? "" : path.slice(q + 1),
  };
};

/** The items of a list header. */
export const items = (value: string): Array<string> =>
  value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** The shapes of `requests`. Keys and values are sorted, so the result is stable. */
export const derive = (requests: Iterable<Recorded>): Shapes => {
  const routes: Record<
    string,
    { queries: Set<string>; headers: Record<string, true | Set<string>>; body?: Shape }
  > = {};
  for (const r of requests) {
    const { route, query } = routeOf(r.method, r.path);
    const at = routes[route] ?? { queries: new Set<string>(), headers: {} };
    routes[route] = at;
    at.queries.add(query);
    for (const [raw, value] of Object.entries(r.headers)) {
      const name = raw.toLowerCase();
      if (TRANSPORT_HEADERS.has(name)) continue;
      if (VALUE_HEADERS.has(name) || LIST_HEADERS.has(name)) {
        const seen = at.headers[name];
        const set = seen instanceof Set ? seen : new Set<string>();
        for (const v of LIST_HEADERS.has(name) ? items(value) : [value]) set.add(v);
        at.headers[name] = set;
      } else at.headers[name] = true;
    }
    if (r.body !== "") at.body = observe(at.body ?? {}, "", JSON.parse(r.body) as Json);
  }
  return Object.fromEntries(
    Object.keys(routes)
      .sort()
      .map((route) => {
        const at = routes[route] as (typeof routes)[string];
        const headers = Object.fromEntries(
          Object.keys(at.headers)
            .sort()
            .map((h) => {
              const v = at.headers[h];
              return [h, v instanceof Set ? sorted(v) : true] as const;
            }),
        );
        return [
          route,
          {
            queries: sorted(at.queries),
            headers,
            ...(at.body ? { body: canonical(at.body) } : {}),
          },
        ];
      }),
  );
};

/** `shape` with every object's keys sorted, so two derivations of the same requests are equal. */
const canonical = (shape: Shape): Shape => {
  const keys = (o: Readonly<Record<string, Shape>>) =>
    Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, canonical(o[k] as Shape)]),
    );
  const out: Shape = {};
  for (const k of [
    "string",
    "number",
    "boolean",
    "null",
    "array",
    "object",
    "typed",
    "opaque",
  ] as const) {
    const v = shape[k];
    if (v === undefined) continue;
    if (k === "array") out.array = canonical(v as Shape);
    else if (k === "object") out.object = keys(v as Record<string, Shape>);
    else if (k === "typed")
      out.typed = Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((t) => [
            t,
            keys((v as Record<string, Record<string, Shape>>)[t] as Record<string, Shape>),
          ]),
      );
    else (out as Record<string, unknown>)[k] = v;
  }
  return out;
};

/**
 * Where two shapes differ, as paths: what `next` has that `was` lacks (`+`), and what `was` had
 * that `next` lacks (`-`). What a re-record changes, for its review.
 */
export const differences = (was: unknown, next: unknown, at = ""): Array<string> => {
  if (JSON.stringify(was) === JSON.stringify(next)) return [];
  const isObject = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObject(was) || !isObject(next))
    return [`~ ${at}: ${JSON.stringify(was)} -> ${JSON.stringify(next)}`];
  const out: Array<string> = [];
  for (const k of sorted([...Object.keys(was), ...Object.keys(next)])) {
    const here = at === "" ? k : `${at}.${k}`;
    if (!(k in was)) out.push(`+ ${here}`);
    else if (!(k in next)) out.push(`- ${here}`);
    else out.push(...differences(was[k], next[k], here));
  }
  return out;
};
