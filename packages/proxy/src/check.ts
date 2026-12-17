// A request against the closed shape (`shape.ts`, `shapes.json`): its route and query, its
// headers by name and, where kept, by value, and its body field by field. The first thing the
// recordings never showed is named; a request with none passes.

import type { Json } from "./json.ts";
import { cutText } from "./json.ts";
import {
  items,
  LIST_HEADERS,
  type RouteShape,
  routeOf,
  type Shape,
  type Shapes,
  TRANSPORT_HEADERS,
  VALUE_HEADERS,
} from "./shape.ts";

/** What the recordings never showed, and where. */
export interface Unseen {
  /** `body.messages[2].content[0].citations`, `header anthropic-beta`, `route POST /v1/models`. */
  readonly at: string;
  readonly why: string;
}

/** A value as a refusal may show it: short, and never a whole string a CLI sent. */
const shown = (v: string) => JSON.stringify(v.length > 64 ? `${v.slice(0, 64)}…` : v);

/** A key a CLI sent, as a refusal's path may name it: as short as `shown` keeps a value. */
export const keyShown = (k: string) => cutText(k, 65);

const kindOf = (v: Json) =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? "object" : typeof v;

/** The first thing in `value` that `shape` never saw, at `at`. */
export const checkValue = (value: Json, shape: Shape, at: string): Unseen | undefined => {
  if (shape.opaque === true) return undefined;
  if (value === null) return shape.null === true ? undefined : { at, why: "null never seen here" };
  if (typeof value === "boolean")
    return shape.boolean?.includes(value) === true
      ? undefined
      : { at, why: `${value} never seen here` };
  if (typeof value === "number")
    return shape.number === true ? undefined : { at, why: "a number never seen here" };
  if (typeof value === "string") {
    if (shape.string === true) return undefined;
    if (shape.string === undefined) return { at, why: "a string never seen here" };
    return shape.string.includes(value)
      ? undefined
      : { at, why: `the value ${shown(value)} never seen here` };
  }
  if (Array.isArray(value)) {
    if (shape.array === undefined) return { at, why: "an array never seen here" };
    for (let i = 0; i < value.length; i++) {
      const u = checkValue(value[i] as Json, shape.array, `${at}[${i}]`);
      if (u !== undefined) return u;
    }
    return undefined;
  }
  const obj = value as { readonly [k: string]: Json };
  const t = obj.type;
  let keys: Readonly<Record<string, Shape>> | undefined;
  if (typeof t === "string") {
    keys = shape.typed !== undefined && Object.hasOwn(shape.typed, t) ? shape.typed[t] : undefined;
    if (keys === undefined)
      return { at: `${at}.type`, why: `the type ${shown(t)} never seen here` };
  } else {
    keys = shape.object;
    if (keys === undefined) return { at, why: `${kindOf(value)} never seen here` };
  }
  for (const [k, v] of Object.entries(obj)) {
    const inner = Object.hasOwn(keys, k) ? keys[k] : undefined;
    if (inner === undefined) return { at: `${at}.${keyShown(k)}`, why: "a field never seen" };
    const u = checkValue(v, inner, `${at}.${k}`);
    if (u !== undefined) return u;
  }
  return undefined;
};

/**
 * The longest value a header whose values are free (a platform's, an id) may have: well above
 * any recorded, so it carries no more than a header of its kind does.
 */
export const MAX_FREE_HEADER = 256;

/** Free headers that are longer by nature: Codex's turn metadata (781 characters recorded). */
const LONGER: Readonly<Record<string, number>> = { "x-codex-turn-metadata": 4096 };

/** The first header of `headers` (lower-case names) that `route` never saw. */
export const checkHeaders = (
  headers: Readonly<Record<string, string>>,
  route: RouteShape,
): Unseen | undefined => {
  for (const [name, value] of Object.entries(headers)) {
    if (TRANSPORT_HEADERS.has(name)) continue;
    const seen = Object.hasOwn(route.headers, name) ? route.headers[name] : undefined;
    if (seen === undefined) return { at: `header ${name}`, why: "a header never seen" };
    if (!/^[\x20-\x7e]*$/.test(value)) return { at: `header ${name}`, why: "not plain text" };
    if (seen === true) {
      const max = Object.hasOwn(LONGER, name) ? (LONGER[name] as number) : MAX_FREE_HEADER;
      if (value.length > max) return { at: `header ${name}`, why: `longer than ${max} characters` };
      continue;
    }
    if (LIST_HEADERS.has(name) && items(value).length === 0)
      return { at: `header ${name}`, why: "an empty list" };
    const values = LIST_HEADERS.has(name) ? items(value) : VALUE_HEADERS.has(name) ? [value] : [];
    for (const v of values)
      if (!seen.includes(v))
        return { at: `header ${name}`, why: `the value ${shown(v)} never seen` };
  }
  return undefined;
};

/**
 * The route's shape, or what was never seen of a request to `method` `path`: the route itself, or
 * its query `on` a route that was seen.
 */
export const checkRoute = (
  shapes: Shapes,
  method: string,
  path: string,
):
  | { readonly route: string; readonly shape: RouteShape }
  | { readonly unseen: Unseen; readonly on: string | undefined } => {
  const { route, query } = routeOf(method, path);
  const shape = Object.hasOwn(shapes, route) ? shapes[route] : undefined;
  if (shape === undefined)
    return { unseen: { at: `route ${route}`, why: "a route never seen" }, on: undefined };
  if (!shape.queries.includes(query))
    return { unseen: { at: `query ${shown(query)}`, why: "a query never seen" }, on: route };
  return { route, shape };
};

/** Whether a request with a body, or without one, was ever seen on the route. */
export const checkBody = (body: Json | undefined, route: RouteShape): Unseen | undefined => {
  if (body === undefined)
    return route.body === undefined ? undefined : { at: "body", why: "a request without a body" };
  if (route.body === undefined) return { at: "body", why: "a body never seen on this route" };
  return checkValue(body, route.body, "body");
};
