// The gate's decision on one request from a container, given the props the platform bound to the
// intercept it came through: allow, with exactly the request to send upstream, or deny, with a
// reason. Pure: no fetch, no token; the gate that sends it injects the row's credential and counts
// the budgets.
//
// The upstream URL is built here from parts already checked, never forwarded as received. A URL
// passes only in the one form a WHATWG parser would leave unchanged, so what the upstream parses
// is what was checked: no userinfo, port, fragment, dot or empty segment (a trailing `/` aside),
// backslash, or byte outside printable ASCII; and in a path no escape the upstream could decode
// into a step up, a second escape or a control (`%2e`, `%2f`, `%5c`, `%25`, `%00`-`%1f`, `%7f`).
// The one exception: on a row with `scopedNames`, the first segment may be `@{scope}%2f{name}`,
// each part as npm takes it (URL-safe, not starting with a period), which decoded is
// `/@{scope}/{name}`: two plain segments, inside the row. A trailing `/` can match only a row of any path or a prefix, where it
// reads as the same place. A query's escapes (`%25` and `%2f` among them) pass only on rows of
// GET and HEAD that keep any query, carry no token, and route by path: decoded once or twice, a
// query is parameters to an allowed path, never another path or host.
//
// The headers sent are the row's, each once, each value printable ASCII or a tab. Framing is never
// copied: the platform frames what it sends. The request's own framing must be unambiguous (one
// `Content-Length` of digits, or `Transfer-Encoding: chunked` alone), and its length is handed on
// for the body to be sent with. A GET or HEAD that says it has a body is refused.
import { type Credential, type Phase, type Props, type Route, type Row, rowsFor } from "./rows.ts";

export type { Props } from "./rows.ts";
export { rowsFor } from "./rows.ts";

export interface Request {
  readonly method: string;
  readonly url: string;
  readonly headers: Iterable<readonly [string, string]>;
}

export type Reason =
  | "props"
  | "method"
  | "header"
  | "upgrade"
  | "url"
  | "scheme"
  | "userinfo"
  | "port"
  | "fragment"
  | "host"
  | "path"
  | "encoding"
  | "route"
  /** Its row has a token, and no window of it is open. */
  | "window"
  /** The job's budget of requests is spent. */
  | "budget";

/** What a denial says for the job's events: bounded, printable. */
export interface Denial {
  readonly host: string;
  readonly reason: Reason;
  readonly path: string;
}

export type Decision =
  | {
      readonly _tag: "Allow";
      readonly row: string;
      readonly method: string;
      readonly url: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      readonly credential: Credential | null;
      /** The body's declared length, to send it with; none for a chunked body or none at all. */
      readonly length: number | null;
    }
  | { readonly _tag: "Deny"; readonly reason: Reason; readonly denial: Denial };

const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const PHASES: ReadonlyArray<unknown> = ["preparing", "publishing", "push"];

/** A GitHub `owner/name`, case-folded, or `undefined`. */
const repoName = (owner: string, name: string): string | undefined =>
  OWNER.test(owner) && NAME.test(name) && name !== "." && name !== ".."
    ? `${owner}/${name}`.toLowerCase()
    : undefined;

const fullName = (v: unknown): v is string => {
  if (typeof v !== "string") return false;
  const [owner, name, more] = v.split("/");
  return more === undefined && repoName(owner ?? "", name ?? "") !== undefined;
};

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 256;

export const decodeProps = (u: unknown): Props | undefined => {
  if (typeof u !== "object" || u === null) return undefined;
  const p = u as Record<string, unknown>;
  const { role, key, nonce, host, repo, agent, phase, fork } = p;
  if (role !== "job" && role !== "publisher") return undefined;
  if (!text(key) || !text(nonce) || typeof host !== "string" || !HOST.test(host)) return undefined;
  if (!fullName(repo) || typeof agent !== "boolean") return undefined;
  if (role === "job" ? phase !== undefined : !PHASES.includes(phase)) return undefined;
  if (phase === "push" ? !fullName(fork) : fork !== undefined) return undefined;
  return {
    role,
    key,
    nonce,
    host,
    repo,
    agent,
    ...(phase === undefined ? {} : { phase: phase as Phase }),
    ...(fork === undefined ? {} : { fork: fork as string }),
  };
};

const GIT = /^\/([^/]+)\/([^/]+)\/(.+)$/;
const GIT_DATA = /^\/repos\/([^/]+)\/([^/]+)\/git\/([^/]+)$/;

const pathMatches = (route: Route, p: Props, path: string): boolean => {
  const pat = route.pattern;
  switch (pat._tag) {
    case "Any":
      return true;
    case "Prefix":
      return path.startsWith(pat.prefix) && path.length > pat.prefix.length;
    case "Exact":
      return path === pat.path;
    case "OneOf":
      return path.startsWith(pat.prefix) && pat.names.includes(path.slice(pat.prefix.length));
    case "Git": {
      const [, owner = "", name = "", tail] = GIT.exec(path) ?? [];
      if (tail !== pat.tail) return false;
      const repo = repoName(owner, name.toLowerCase().endsWith(".git") ? name.slice(0, -4) : name);
      if (repo === undefined) return false;
      const job = p.repo.toLowerCase();
      return pat.repo === "job"
        ? repo === job
        : pat.repo === "fork"
          ? repo === p.fork?.toLowerCase()
          : repo !== job;
    }
    case "GitData": {
      const [, owner = "", name = "", kind = ""] = GIT_DATA.exec(path) ?? [];
      return repoName(owner, name) === p.repo.toLowerCase() && pat.kinds.includes(kind);
    }
  }
};

/** Whether `row` allows this method, path and query for these props. */
export const matches = (row: Row, p: Props, method: string, path: string, query: string): boolean =>
  row.routes.some(
    (route) =>
      route.methods.includes(method) &&
      (route.query._tag === "None"
        ? query === ""
        : route.query._tag === "Any" || route.query.values.includes(query)) &&
      pathMatches(route, p, path),
  );

/** How long a denial's text may be, and how many paths per host and reason are kept. */
export const DENIAL_TEXT = 256;
export const DENIAL_PATHS = 50;

/** The longest URL passed upstream: a signed release URL is well under it. */
export const URL_MAX = 8_192;

const printable = (s: string) => s.slice(0, DENIAL_TEXT).replace(/[^\x20-\x7e]/g, "?");

const URL_FORM = /^([^:/?#]+):\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(#.*)?$/s;
/** A path's characters as a WHATWG parser leaves them: RFC 3986's, less what it would escape. */
const PATH_CHARS = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/]*$/;
const QUERY_CHARS = /^[A-Za-z0-9\-._~!$&()*+,;=:@%/?]*$/;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** A field value as HTTP permits it, less `obs-text`: printable ASCII, space and tab. */
const FIELD_VALUE = /^[\t\x20-\x7e]*$/;
/** npm's scoped package name, its `/` escaped: each part URL-safe and not starting with a period. */
const SCOPED = /^@[\w~!*'()-][\w.~!*'()-]*%2[fF][\w~!*'()-][\w.~!*'()-]*$/;
const FRAMING = new Set(["content-length", "transfer-encoding"]);
const REFUSED_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);

/** Every escape well formed; none, in a path, that decodes to what the upstream would act on. */
const escapes = (s: string, inPath: boolean): boolean => {
  for (let i = s.indexOf("%"); i >= 0; i = s.indexOf("%", i + 1)) {
    const hex = s.slice(i + 1, i + 3);
    if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return false;
    const b = Number.parseInt(hex, 16);
    if (inPath && (b === 0x2e || b === 0x2f || b === 0x5c || b === 0x25 || b < 0x20 || b === 0x7f))
      return false;
  }
  return true;
};

export const decide = (props: unknown, req: Request): Decision => {
  const p = decodeProps(props);
  const deny = (reason: Reason): Decision => {
    const authority = req.url.indexOf("//");
    const at = authority < 0 ? 0 : req.url.indexOf("/", authority + 2);
    return {
      _tag: "Deny",
      reason,
      denial: { host: p?.host ?? "?", reason, path: printable(at < 0 ? "" : req.url.slice(at)) },
    };
  };
  if (p === undefined) return deny("props");
  if (!/^[A-Z]+$/.test(req.method) || REFUSED_METHODS.has(req.method)) return deny("method");

  const sent: Array<readonly [string, string]> = [];
  const framing = new Map<string, string>();
  for (const [rawName, value] of req.headers) {
    const name = rawName.toLowerCase();
    if (!TOKEN.test(rawName) || !FIELD_VALUE.test(value)) return deny("header");
    if (name === "upgrade") return deny("upgrade");
    if (name === "connection" && value.split(",").some((t) => t.trim().toLowerCase() === "upgrade"))
      return deny("upgrade");
    if (name === "host" && value !== p.host) return deny("host");
    if (sent.some(([n]) => n === name)) return deny("header");
    if (FRAMING.has(name)) framing.set(name, value);
    sent.push([name, value]);
  }
  const declared = framing.get("content-length");
  const chunked = framing.get("transfer-encoding");
  if (declared !== undefined && (chunked !== undefined || !/^\d{1,15}$/.test(declared)))
    return deny("header");
  if (chunked !== undefined && chunked.toLowerCase() !== "chunked") return deny("header");
  // A GET or HEAD carries no body: one that says it does is refused, whatever its length.
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    ((declared !== undefined && Number(declared) > 0) || chunked !== undefined)
  )
    return deny("header");

  if (req.url.length > URL_MAX || !/^[\x21-\x7e]*$/.test(req.url)) return deny("url");
  const m = URL_FORM.exec(req.url);
  if (m === null) return deny("url");
  const [, scheme = "", authority = "", path = "", query = "", fragment] = m;
  if ((scheme !== "https" && scheme !== "http") || path === "") return deny("url");
  if (fragment !== undefined) return deny("fragment");
  if (authority.includes("@")) return deny("userinfo");
  if (authority.includes(":")) return deny("port");
  if (authority !== p.host) return deny("host");
  const rows = rowsFor(p).filter((r) => r.hosts.includes(p.host));
  if (rows.length === 0) return deny("host");
  if (rows.some((r) => r.scheme !== `${scheme}:`)) return deny("scheme");

  if (!PATH_CHARS.test(path) || !QUERY_CHARS.test(query)) return deny("url");
  const segments = path.slice(1).split("/");
  if (segments.some((s, i) => s === "." || s === ".." || (s === "" && i < segments.length - 1)))
    return deny("path");
  // A scoped name in the first segment is checked whole by its grammar; the rest as any path.
  const first = segments[0] as string;
  const scoped = rows.every((r) => r.scopedNames) && SCOPED.test(first);
  const rest = scoped ? path.slice(1 + first.length) : path;
  if (!escapes(rest, true) || !escapes(query, false)) return deny("encoding");

  const row = rows.find((r) => matches(r, p, req.method, path, query));
  if (row === undefined) return deny("route");
  return {
    _tag: "Allow",
    row: row.id,
    method: req.method,
    url: `${row.scheme}//${p.host}${path}${query === "" ? "" : `?${query}`}`,
    headers: sent.filter(([name]) => row.headers.includes(name)),
    credential: row.credential,
    length: declared === undefined ? null : Number(declared),
  };
};

/** Each host and reason's denials so far: a count and the first paths, so no job can fill a log. */
export interface Denied {
  readonly host: string;
  readonly reason: Reason;
  readonly count: number;
  readonly paths: ReadonlyArray<string>;
}

export type Denials = ReadonlyMap<string, Denied>;

export const noDenials: Denials = new Map();

export const recordDenial = (denials: Denials, d: Denial): Denials => {
  const host = printable(d.host);
  const key = `${host} ${d.reason}`;
  const was = denials.get(key);
  const paths = was?.paths ?? [];
  return new Map(denials).set(key, {
    host,
    reason: d.reason,
    count: (was?.count ?? 0) + 1,
    paths: paths.length >= DENIAL_PATHS ? paths : [...paths, printable(d.path)],
  });
};
