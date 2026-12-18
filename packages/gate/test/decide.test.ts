// The gate's decision on a request from a container: allow, with exactly the request to send
// upstream, or deny, with a reason. The table of rows is pinned; every row is tried with every
// shape of URL and header the decision must refuse; random requests check that whatever is
// allowed, parsed again, is what its row allows.
import { describe, expect, it } from "@effect/vitest";
import * as Gate from "../src/decide.ts";
import { ROWS, type Row } from "../src/rows.ts";

const props = (p: Partial<Gate.Props> = {}): Gate.Props => ({
  role: "job",
  key: "job-key",
  nonce: "nonce-1",
  host: "github.com",
  repo: "Owner/Repo",
  agent: true,
  ...p,
});

interface Parts {
  scheme: string;
  authority: string;
  path: string;
  query: string;
  fragment?: string;
}

const url = (u: Parts) =>
  `${u.scheme}//${u.authority}${u.path}${u.query === "" ? "" : `?${u.query}`}${u.fragment === undefined ? "" : `#${u.fragment}`}`;

interface Sample {
  readonly row: Row;
  readonly props: Gate.Props;
  readonly method: string;
  readonly parts: Parts;
}

/** One request each row allows, for each of its routes, with the props it needs. */
const samples = (): Array<Sample> =>
  ROWS.flatMap((row) => {
    const host = row.hosts[0] as string;
    const phase = row.phases.includes("publishing") ? "publishing" : row.phases[0];
    const fixed = props({
      role: row.role,
      host,
      agent: true,
      ...(phase === undefined ? {} : { phase }),
      ...(phase === "push" ? { fork: "Forker/Repo-Fork" } : {}),
    });
    return row.routes.map((route) => {
      const pat = route.pattern;
      const path =
        pat._tag === "Any"
          ? "/some/path-1.0.tgz"
          : pat._tag === "Prefix"
            ? `${pat.prefix}github.com/a/b/@v/v1.zip`
            : pat._tag === "Exact"
              ? pat.path
              : pat._tag === "OneOf"
                ? `${pat.prefix}${pat.names[0]}`
                : pat._tag === "Git"
                  ? `/${pat.repo === "fork" ? "Forker/Repo-Fork" : pat.repo === "job" ? "Owner/Repo" : "other/dep"}.git/${pat.tail}`
                  : `/repos/Owner/Repo/git/${pat.kinds[0]}`;
      const query =
        route.query._tag === "Exact"
          ? (route.query.values.find((v) => v !== "") ?? "")
          : route.query._tag === "Any"
            ? "X-Amz-Signature=abc&Expires=1"
            : "";
      return {
        row,
        props: fixed,
        method: route.methods[0] as string,
        parts: { scheme: row.scheme, authority: host, path, query },
      };
    });
  });

const ask = (
  s: Sample,
  over: Partial<Parts> = {},
  method = s.method,
  headers: Array<[string, string]> = [],
) => Gate.decide(s.props, { method, url: url({ ...s.parts, ...over }), headers });

describe("an allowed request", () => {
  it("is each row's sample, sent upstream as built from its checked parts", () => {
    for (const s of samples()) {
      const d = ask(s, {}, s.method, [
        ["Accept", "*/*"],
        ["Authorization", "Bearer from-the-container"],
        ["Cookie", "a=b"],
        ["X-Forwarded-For", "1.2.3.4"],
      ]);
      expect(d, `${s.row.id} ${url(s.parts)}`).toEqual({
        _tag: "Allow",
        row: s.row.id,
        method: s.method,
        url: url(s.parts),
        headers:
          s.row.id === "10"
            ? [
                ["accept", "*/*"],
                ["authorization", "Bearer from-the-container"],
              ]
            : [["accept", "*/*"]],
        credential: s.row.credential,
        length: null,
      });
    }
  });

  it("row 1 takes the job's repository with or without .git, in any case, and injects for it alone", () => {
    for (const path of [
      "/Owner/Repo/info/refs",
      "/owner/repo.git/info/refs",
      "/OWNER/REPO.git/info/refs",
    ]) {
      const d = Gate.decide(props({ agent: false }), {
        method: "GET",
        url: `https://github.com${path}?service=git-upload-pack`,
        headers: [],
      });
      expect(d, path).toMatchObject({ _tag: "Allow", row: "1", credential: "read" });
    }
    const other = {
      method: "POST",
      url: "https://github.com/other/dep/git-upload-pack",
      headers: [],
    };
    expect(Gate.decide(props({ agent: true }), other)).toMatchObject({
      row: "1b",
      credential: null,
    });
    expect(Gate.decide(props({ agent: false }), other)).toMatchObject({
      _tag: "Deny",
      reason: "route",
    });
  });

  it("is built from its checked parts, not passed on as received", () => {
    const p = props({ host: "job.mergeloop.internal" });
    expect(
      Gate.decide(p, {
        method: "GET",
        url: "http://job.mergeloop.internal/jobs/self/spec?",
        headers: [],
      }),
    ).toMatchObject({ _tag: "Allow", url: "http://job.mergeloop.internal/jobs/self/spec" });
  });

  it("row 3 keeps a signed query exactly as sent", () => {
    const signed =
      "https://objects.githubusercontent.com/github-production-release-asset/1/2?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=a%2F20261210%2Fus-east-1&X-Amz-Signature=0f&response-content-disposition=attachment%3B%20filename%3Dx.tgz";
    expect(
      Gate.decide(props({ host: "objects.githubusercontent.com" }), {
        method: "GET",
        url: signed,
        headers: [],
      }),
    ).toMatchObject({ _tag: "Allow", url: signed });
  });
});

describe("a denied request", () => {
  const deny = (
    p: Gate.Props,
    method: string,
    u: string,
    headers: Array<[string, string]> = [],
  ) => {
    const d = Gate.decide(p, { method, url: u, headers });
    return d._tag === "Deny" ? d.reason : `allowed as ${d.row}`;
  };

  it("never reaches git-receive-pack from a job, nor a fork's repository outside the push", () => {
    expect(deny(props(), "POST", "https://github.com/Owner/Repo/git-receive-pack")).toBe("route");
    expect(
      deny(props(), "GET", "https://github.com/Owner/Repo/info/refs?service=git-receive-pack"),
    ).toBe("route");
    const publisher = props({ role: "publisher", phase: "publishing" });
    expect(deny(publisher, "POST", "https://github.com/Forker/Repo-Fork/git-receive-pack")).toBe(
      "route",
    );
    const push = props({ role: "publisher", phase: "push", fork: "Forker/Repo-Fork" });
    expect(deny(push, "POST", "https://github.com/Owner/Repo/git-receive-pack")).toBe("route");
    expect(deny(push, "POST", "https://github.com/Forker/Other/git-receive-pack")).toBe("route");
  });

  it("lets the publisher create objects only: no ref, no GraphQL, no read, no other repository", () => {
    const p = props({ role: "publisher", phase: "publishing", host: "api.github.com" });
    for (const [method, path] of [
      ["POST", "/repos/Owner/Repo/git/refs"],
      ["PATCH", "/repos/Owner/Repo/git/refs/heads/main"],
      ["POST", "/repos/Owner/Repo/git/tags"],
      ["POST", "/graphql"],
      ["GET", "/repos/Owner/Repo/pulls/1"],
      ["GET", "/repos/Owner/Repo/git/ref/pull/1/head"],
      ["POST", "/repos/Other/Repo/git/blobs"],
      ["POST", "/repos/Owner/Repo/git/blobs/extra"],
    ] as const) {
      expect(deny(p, method, `https://api.github.com${path}`), `${method} ${path}`).toBe("route");
    }
    // A fork's push step creates no object.
    expect(
      deny(
        { ...p, phase: "push", fork: "someone/fork" },
        "POST",
        "https://api.github.com/repos/Owner/Repo/git/blobs",
      ),
    ).toBe("host");
  });

  it("keeps storage.googleapis.com to the Go proxy's bucket", () => {
    const p = props({ host: "storage.googleapis.com" });
    for (const path of [
      "/other-bucket/x",
      "/proxy-golang-org-prod",
      "/proxy-golang-org-prod/",
      "/proxy-golang-org-prodx/y",
    ]) {
      expect(deny(p, "GET", `https://storage.googleapis.com${path}`), path).toBe("route");
    }
  });

  it("gives the publisher's mailbox to a publisher alone, and takes only the protocol's files", () => {
    expect(
      deny(
        props({ host: "job.mergeloop.internal" }),
        "POST",
        "http://job.mergeloop.internal/jobs/self/fetched",
      ),
    ).toBe("route");
    expect(
      deny(
        props({ host: "job.mergeloop.internal" }),
        "POST",
        "http://job.mergeloop.internal/jobs/self/files/other.txt",
      ),
    ).toBe("route");
  });

  it("refuses a Host header that names another registration than the props'", () => {
    const p = props({ host: "job.mergeloop.internal" });
    expect(
      deny(p, "GET", "http://job.mergeloop.internal/jobs/self/spec", [
        ["Host", "models.mergeloop.internal"],
      ]),
    ).toBe("host");
  });

  it("refuses props it cannot read, whatever the request", () => {
    for (const bad of [
      undefined,
      {},
      { ...props(), role: "other" },
      { ...props(), host: "GitHub.com" },
      { ...props(), host: "github.com." },
      { ...props(), repo: "no-slash" },
      { ...props(), repo: "a/b/c" },
      { ...props(), agent: "yes" },
      { ...props(), phase: "push" },
      { ...props(), phase: "publishing" },
      { ...props(), phase: "push", fork: "Forker/Repo-Fork" },
      { ...props({ role: "publisher" }) },
      { ...props({ role: "publisher", phase: "push" }) },
      { ...props({ role: "publisher", phase: "preparing", fork: "a/b" }) },
      { ...props(), key: "" },
    ]) {
      const d = Gate.decide(bad, {
        method: "GET",
        url: "https://github.com/Owner/Repo/info/refs?service=git-upload-pack",
        headers: [],
      });
      expect(d._tag === "Deny" ? d.reason : d._tag, JSON.stringify(bad)).toBe("props");
    }
  });
});

/** A shape of request the decision must refuse on every row, or allow where `allowedOn` says. */
interface Shape {
  readonly name: string;
  readonly reason: Gate.Reason | ReadonlyArray<Gate.Reason>;
  readonly apply: (s: Sample) => {
    method?: string;
    parts?: Partial<Parts>;
    headers?: Array<[string, string]>;
  };
  readonly allowedOn?: (row: Row) => boolean;
}

const anyPath = (r: Row) => r.routes.every((route) => route.pattern._tag === "Any");
const anyQuery = (r: Row) => r.routes.every((route) => route.query._tag === "Any");
const segment = (s: Sample, insert: string) => {
  const [first, ...rest] = s.parts.path.slice(1).split("/");
  return `/${first}/${insert}/${rest.join("/")}`;
};

const SHAPES: ReadonlyArray<Shape> = [
  { name: "CONNECT", reason: "method", apply: () => ({ method: "CONNECT" }) },
  { name: "TRACE", reason: "method", apply: () => ({ method: "TRACE" }) },
  {
    name: "a method in lower case",
    reason: "method",
    apply: (s) => ({ method: s.method.toLowerCase() }),
  },
  { name: "a method no row has", reason: "route", apply: () => ({ method: "DELETE" }) },
  { name: "an upgrade", reason: "upgrade", apply: () => ({ headers: [["Upgrade", "websocket"]] }) },
  {
    name: "a connection upgrade among tokens",
    reason: "upgrade",
    apply: () => ({ headers: [["Connection", "keep-alive, Upgrade"]] }),
  },
  {
    name: "another Host header",
    reason: "host",
    apply: () => ({ headers: [["Host", "example.com"]] }),
  },
  {
    name: "a header value with a line break",
    reason: "header",
    apply: () => ({ headers: [["Accept", "a\r\nX: y"]] }),
  },
  {
    name: "the other scheme",
    reason: "scheme",
    apply: (s) => ({ parts: { scheme: s.parts.scheme === "https:" ? "http:" : "https:" } }),
  },
  {
    name: "a scheme in upper case",
    reason: "url",
    apply: (s) => ({ parts: { scheme: s.parts.scheme.toUpperCase() } }),
  },
  {
    name: "the default port",
    reason: "port",
    apply: (s) => ({ parts: { authority: `${s.parts.authority}:443` } }),
  },
  {
    name: "another port",
    reason: "port",
    apply: (s) => ({ parts: { authority: `${s.parts.authority}:8443` } }),
  },
  {
    name: "userinfo",
    reason: "userinfo",
    apply: (s) => ({ parts: { authority: `user:pass@${s.parts.authority}` } }),
  },
  {
    name: "an empty userinfo",
    reason: "userinfo",
    apply: (s) => ({ parts: { authority: `@${s.parts.authority}` } }),
  },
  { name: "a fragment", reason: "fragment", apply: () => ({ parts: { fragment: "x" } }) },
  { name: "an empty fragment", reason: "fragment", apply: () => ({ parts: { fragment: "" } }) },
  {
    name: "an absolute target at another host",
    reason: "host",
    apply: () => ({ parts: { authority: "example.com" } }),
  },
  {
    name: "a host in upper case",
    reason: "host",
    apply: (s) => ({ parts: { authority: s.parts.authority.toUpperCase() } }),
  },
  {
    name: "a host with a trailing dot",
    reason: "host",
    apply: (s) => ({ parts: { authority: `${s.parts.authority}.` } }),
  },
  {
    name: "a host whose suffix is the props'",
    reason: "host",
    apply: (s) => ({ parts: { authority: `x${s.parts.authority}` } }),
  },
  {
    name: "an internationalised host",
    reason: "url",
    apply: () => ({ parts: { authority: "gіthub.com" } }),
  },
  {
    name: "a host in punycode",
    reason: "host",
    apply: () => ({ parts: { authority: "xn--gthub-n4a.com" } }),
  },
  { name: "no path", reason: "url", apply: () => ({ parts: { path: "" } }) },
  {
    name: "a dot-dot segment",
    reason: "path",
    apply: (s) => ({ parts: { path: segment(s, "..") } }),
  },
  { name: "a dot segment", reason: "path", apply: (s) => ({ parts: { path: segment(s, ".") } }) },
  { name: "an empty segment", reason: "path", apply: (s) => ({ parts: { path: segment(s, "") } }) },
  {
    name: "an encoded dot-dot",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "%2e%2E") } }),
  },
  {
    name: "an encoded dot in a name",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "a%2Eb") } }),
  },
  {
    name: "an encoded slash",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "a%2fb") } }),
  },
  {
    name: "a scoped name in the first segment",
    reason: ["encoding", "route"],
    apply: (s) => ({ parts: { path: `/@scope%2fname${s.parts.path}` } }),
    allowedOn: (r) => r.scopedNames,
  },
  {
    name: "a scoped name that decodes to a step up",
    reason: "encoding",
    apply: (s) => ({ parts: { path: `/@scope%2f..${s.parts.path}` } }),
  },
  {
    name: "an encoded backslash",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "a%5Cb") } }),
  },
  { name: "a backslash", reason: "url", apply: (s) => ({ parts: { path: segment(s, "a\\b") } }) },
  {
    name: "a double encoding",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "%252e%252e") } }),
  },
  {
    name: "a broken escape",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "a%zzb") } }),
  },
  {
    name: "an encoded NUL",
    reason: "encoding",
    apply: (s) => ({ parts: { path: segment(s, "a%00b") } }),
  },
  { name: "a raw space", reason: "url", apply: (s) => ({ parts: { path: segment(s, "a b") } }) },
  { name: "a raw tab", reason: "url", apply: (s) => ({ parts: { path: segment(s, "a\tb") } }) },
  {
    name: "a raw non-ASCII letter",
    reason: "url",
    apply: (s) => ({ parts: { path: segment(s, "é") } }),
  },
  {
    name: "a segment added",
    reason: "route",
    apply: (s) => ({ parts: { path: `${s.parts.path}/extra` } }),
    allowedOn: (r) => anyPath(r) || r.routes.some((route) => route.pattern._tag === "Prefix"),
  },
  {
    name: "a query where none is allowed",
    reason: "route",
    apply: (s) => ({ parts: { query: s.parts.query === "" ? "a=1" : `${s.parts.query}&a=1` } }),
    allowedOn: anyQuery,
  },
  {
    name: "a query with a broken escape",
    reason: "encoding",
    apply: () => ({ parts: { query: "a=%zz" } }),
  },
  { name: "a query with a raw space", reason: "url", apply: () => ({ parts: { query: "a=b c" } }) },
  // A URL parser escapes these in a query, so the upstream would receive other bytes than checked.
  { name: "a query with a quote", reason: "url", apply: () => ({ parts: { query: "a='b'" } }) },
  {
    name: "a query with a double quote",
    reason: "url",
    apply: () => ({ parts: { query: 'a="b"' } }),
  },
  {
    name: "a query with an angle bracket",
    reason: "url",
    apply: () => ({ parts: { query: "a=<b>" } }),
  },
  {
    name: "a trailing slash",
    reason: "route",
    apply: (s) => ({ parts: { path: `${s.parts.path}/` } }),
    allowedOn: (r) => anyPath(r) || r.routes.some((route) => route.pattern._tag === "Prefix"),
  },
];

/** Every shape on every row's sample: what the decision got wrong, if anything. */
const wrongs = (decide: typeof Gate.decide): Array<string> => {
  const found: Array<string> = [];
  for (const s of samples()) {
    for (const shape of SHAPES) {
      const t = shape.apply(s);
      const d = decide(s.props, {
        method: t.method ?? s.method,
        url: url({ ...s.parts, ...t.parts }),
        headers: t.headers ?? [],
      });
      const reasons = typeof shape.reason === "string" ? [shape.reason] : shape.reason;
      const ok =
        shape.allowedOn?.(s.row) === true
          ? d._tag === "Allow"
          : d._tag === "Deny" && reasons.includes(d.reason);
      if (!ok)
        found.push(
          `${s.row.id} ${s.method} ${url(s.parts)}: ${shape.name} -> ${d._tag === "Deny" ? d.reason : `allowed as ${d.row}`}`,
        );
    }
  }
  return found;
};

describe("every shape a request must not take, on every row", () => {
  it("is refused with its reason, or allowed only where the row says so", () => {
    expect(wrongs(Gate.decide)).toEqual([]);
  });

  // Three validators that look right, each with a hole the table finds.
  it("finds the hole in a validator that checks the parsed URL and forwards the string", () => {
    const parsedNotSent: typeof Gate.decide = (p, r) => {
      let u: URL;
      try {
        u = new URL(r.url);
      } catch {
        return Gate.decide(p, r);
      }
      const d = Gate.decide(p, {
        ...r,
        url: `${u.protocol}//${u.hostname}${u.pathname}${u.search}`,
      });
      return d._tag === "Allow" ? { ...d, url: r.url } : d;
    };
    expect(wrongs(parsedNotSent)).toContainEqual(expect.stringContaining("userinfo -> allowed"));
    expect(wrongs(parsedNotSent)).toContainEqual(
      expect.stringContaining("a dot-dot segment -> allowed"),
    );
  });

  it("finds the hole in a validator that decodes the path before matching it", () => {
    const decoded: typeof Gate.decide = (p, r) => {
      const at = r.url.indexOf("/", r.url.indexOf("//") + 2);
      const decodedUrl = at < 0 ? r.url : r.url.slice(0, at) + safeDecode(r.url.slice(at));
      const d = Gate.decide(p, { ...r, url: decodedUrl });
      return d._tag === "Allow" ? { ...d, url: r.url } : d;
    };
    expect(
      wrongs(decoded).some((w) => /an encoded (slash|dot-dot|backslash) -> (allowed|path)/.test(w)),
    ).toBe(true);
  });

  it("finds the hole in a validator that matches the host by its suffix", () => {
    const suffix: typeof Gate.decide = (p, r) => {
      const m = /^([a-z]+:\/\/)([^/?#]*)(.*)$/is.exec(r.url);
      const host = (p as Gate.Props).host;
      if (m === null || !(m[2] as string).endsWith(host)) return Gate.decide(p, r);
      const d = Gate.decide(p, { ...r, url: `${m[1]}${host}${m[3]}` });
      return d._tag === "Allow" ? { ...d, url: r.url } : d;
    };
    expect(wrongs(suffix)).toContainEqual(
      expect.stringContaining("a host whose suffix is the props' -> allowed"),
    );
  });
});

const safeDecode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

describe("any request the decision allows", () => {
  it("parsed again, is at the props' host, on the row's scheme, canonical, and matched by its row", () => {
    // Replay a failure with the seed and case its message names.
    const SEED = Number(process.env.GATE_SEED ?? 7);
    let seed = SEED;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
    const pieces = [
      "Owner",
      "owner",
      "Repo",
      "repo.git",
      "other",
      "dep",
      "info",
      "refs",
      "git-upload-pack",
      "git-receive-pack",
      "repos",
      "git",
      "blobs",
      "refs",
      "jobs",
      "self",
      "spec",
      "files",
      "result.json",
      "done",
      "fetched",
      "bundle",
      "0",
      "31",
      "32",
      "anthropic",
      "v1",
      "messages",
      "count_tokens",
      "openai",
      "responses",
      "api",
      "hello",
      "proxy-golang-org-prod",
      "%2e",
      "%2f",
      "%2F",
      "%5c",
      "%25",
      "..",
      ".",
      "",
      "a b",
      "é",
      "x%41y",
      "@scope%2fname",
      "@-s%2f~n",
      "@.s%2fn",
      "@s%2f.n",
      ";",
      "a:b",
      "~",
      "+",
      "*",
    ];
    const queries = [
      "",
      "service=git-upload-pack",
      "service=git-receive-pack",
      "beta=true",
      "a=1&b=%2F",
      "x",
      "a=%zz",
      "#",
    ];
    const hosts = [
      ...new Set(ROWS.flatMap((r) => r.hosts)),
      "example.com",
      "GitHub.com",
      "github.com.",
    ];
    let allowed = 0;
    for (let i = 0; i < 40_000; i++) {
      const at = (u: string) => `seed ${SEED}, case ${i}: ${u}`;
      const row = pick(ROWS);
      const host = pick(row.hosts);
      const p = props({
        role: row.role,
        host,
        agent: next() < 0.7,
        ...(row.role === "publisher"
          ? pick([
              { phase: "preparing" },
              { phase: "publishing" },
              { phase: "push", fork: "Forker/Repo-Fork" },
            ] as const)
          : {}),
      });
      const segments = Array.from({ length: 1 + Math.floor(next() * 5) }, () => pick(pieces));
      const q = pick(queries);
      const u = `${pick([row.scheme, row.scheme, "https:", "http:"])}//${next() < 0.85 ? host : pick(hosts)}/${segments.join("/")}${q === "" ? "" : `?${q}`}`;
      const d = Gate.decide(p, {
        method: pick([...row.routes.flatMap((r) => r.methods), "GET", "PUT"]),
        url: u,
        headers: [],
      });
      if (d._tag !== "Allow") continue;
      allowed++;
      const parsed = new URL(d.url);
      const by = ROWS.find((r) => r.id === d.row) as Row;
      expect(parsed.href, at(u)).toBe(d.url);
      expect(parsed.hostname, at(u)).toBe(p.host);
      expect(
        [parsed.protocol, parsed.port, parsed.username, parsed.password, parsed.hash],
        at(u),
      ).toEqual([by.scheme, "", "", "", ""]);
      expect(Gate.rowsFor(p).includes(by), at(u)).toBe(true);
      expect(Gate.matches(by, p, d.method, parsed.pathname, parsed.search.slice(1)), at(u)).toBe(
        true,
      );
      // No segment the upstream could read as a step up, or as two; a trailing slash is kept.
      const segs = parsed.pathname.split("/").slice(1);
      expect(
        segs.some((s, i) => s === "." || s === ".." || (s === "" && i < segs.length - 1)),
        at(u),
      ).toBe(false);
      expect(/%(2e|5c|25)/i.test(parsed.pathname), at(u)).toBe(false);
      // An encoded slash only as a scoped name, first; and the path as an upstream reads it once
      // decoded has no step up either.
      const slashes = parsed.pathname.match(/%2f/gi) ?? [];
      if (slashes.length > 0) {
        expect(by.scopedNames && slashes.length === 1, at(u)).toBe(true);
        expect(/^\/@[^./][^/]*%2f[^./]/i.test(parsed.pathname), at(u)).toBe(true);
      }
      const read = decodeURIComponent(parsed.pathname).split("/").slice(1);
      expect(
        read.some((s, k) => s === "." || s === ".." || (s === "" && k < read.length - 1)),
        at(u),
      ).toBe(false);
    }
    expect(allowed).toBeGreaterThan(500);
  });
});

describe("what a denial records", () => {
  it("is bounded: a count per host and reason, its first paths, each cut", () => {
    let denials = Gate.noDenials;
    for (let i = 0; i < 20_000; i++) {
      denials = Gate.recordDenial(denials, {
        host: i % 2 === 0 ? "github.com" : "x".repeat(10_000),
        reason: i % 3 === 0 ? "route" : "path",
        path: `/${"a".repeat(i)}\u0000\n${i}`,
      });
    }
    expect(denials.size).toBe(4);
    for (const d of denials.values()) {
      expect(d.paths.length).toBe(Gate.DENIAL_PATHS);
      expect(d.host.length).toBeLessThanOrEqual(Gate.DENIAL_TEXT);
      for (const p of d.paths) {
        expect(p.length).toBeLessThanOrEqual(Gate.DENIAL_TEXT);
        expect(/^[\x20-\x7e]*$/.test(p)).toBe(true);
      }
    }
    expect([...denials.values()].reduce((n, d) => n + d.count, 0)).toBe(20_000);
  });

  it("names the request's path as sent, cut and made printable", () => {
    const d = Gate.decide(props(), {
      method: "GET",
      url: `https://github.com/${"é".repeat(400)}`,
      headers: [],
    });
    if (d._tag !== "Deny") throw new Error("allowed");
    expect(d.denial.host).toBe("github.com");
    expect(d.denial.path.length).toBeLessThanOrEqual(Gate.DENIAL_TEXT);
    expect(/^[\x20-\x7e]*$/.test(d.denial.path)).toBe(true);
  });
});

describe("the scoped-name exception", () => {
  const npm = props({ host: "registry.npmjs.org" });
  const get = (p: Gate.Props, u: string) => Gate.decide(p, { method: "GET", url: u, headers: [] });

  it("takes a scoped package's name as npm writes it, in the first segment alone", () => {
    for (const path of [
      "/@scope%2fname",
      "/@Scope%2FName",
      "/@my-org%2fpkg.js",
      "/@scope%2fname/1.2.3",
      // npm takes a scope or a name of any URL-safe characters that does not start with a period;
      // npm writes it as `name.replace("/", "%2f")`, pnpm as `@` and `encodeURIComponent` of the rest.
      "/@scope%2f-foo",
      "/@-scope%2fname",
      "/@scope%2f~foo",
      "/@scope%2f_foo",
      "/@_scope%2fname",
      "/@scope%2f(x)!*'",
    ]) {
      expect(get(npm, `https://registry.npmjs.org${path}`), path).toMatchObject({
        _tag: "Allow",
        row: "4",
      });
    }
  });

  it("refuses an encoded slash anywhere else, and anything that decodes to a step up", () => {
    for (const [host, path] of [
      ["registry.npmjs.org", "/@scope%2f..%2fsecret"],
      ["registry.npmjs.org", "/a%2f..%2fb"],
      ["registry.npmjs.org", "/.%2fsecret"],
      ["registry.npmjs.org", "/..%2fsecret"],
      ["registry.npmjs.org", "/%2f%2fsecret"],
      ["registry.yarnpkg.com", "/a%2F..%2Fb"],
      ["registry.npmjs.org", "/@scope%2f.."],
      ["registry.npmjs.org", "/@..%2fname"],
      ["registry.npmjs.org", "/@.scope%2fname"],
      ["registry.npmjs.org", "/@scope%2f.name"],
      ["registry.npmjs.org", "/@scope%2fname%2fmore"],
      ["registry.npmjs.org", "/@scope%2f"],
      ["registry.npmjs.org", "/@%2fname"],
      ["registry.npmjs.org", "/@scope/name%2f..%2f..%2fx"],
      ["registry.npmjs.org", "/@scope%2fname/a%2f..%2fb"],
      ["registry.npmjs.org", "/@scope%2fname/%2f"],
      ["registry.npmjs.org", "/x/@scope%2fname"],
      ["registry.npmjs.org", "/x@scope%2fname"],
      ["nodejs.org", "/dist%2f..%2fsecret"],
      ["nodejs.org", "/@scope%2fname"],
      // Only `npm dist-tag` sends this, never an install, so the exception stays at the first segment.
      ["registry.npmjs.org", "/-/package/@scope%2fname/dist-tags"],
    ] as const) {
      const d = get(props({ host }), `https://${host}${path}`);
      expect(d._tag === "Deny" ? d.reason : `allowed as ${d.row}`, `${host}${path}`).toBe(
        "encoding",
      );
    }
  });
});

describe("the headers sent upstream", () => {
  const post = (headers: Array<[string, string]>) =>
    Gate.decide(props(), {
      method: "POST",
      url: "https://github.com/Owner/Repo/git-upload-pack",
      headers,
    });
  const why = (d: Gate.Decision) =>
    d._tag === "Deny" ? d.reason : `allowed: ${JSON.stringify(d.headers)}`;

  it("are refused when the request's framing is ambiguous", () => {
    for (const h of [
      [
        ["content-length", "10"],
        ["content-length", "20"],
      ],
      [
        ["content-length", "10"],
        ["Content-Length", "10"],
      ],
      [["content-length", "abc"]],
      [["content-length", "-1"]],
      [["content-length", "1e3"]],
      [["content-length", " 10"]],
      [
        ["content-length", "10"],
        ["transfer-encoding", "chunked"],
      ],
      [["transfer-encoding", "gzip, chunked"]],
      [["transfer-encoding", "identity"]],
    ] as Array<Array<[string, string]>>) {
      expect(why(post(h)), JSON.stringify(h)).toBe("header");
    }
  });

  it("never copy framing, and hand on the declared length for the body to be sent with", () => {
    const d = post([
      ["Content-Length", "10"],
      ["content-type", "application/x-git-upload-pack-request"],
    ]);
    expect(d).toMatchObject({
      _tag: "Allow",
      headers: [["content-type", "application/x-git-upload-pack-request"]],
      length: 10,
    });
    expect(post([["transfer-encoding", "chunked"]])).toMatchObject({
      _tag: "Allow",
      headers: [],
      length: null,
    });
    expect(post([])).toMatchObject({ _tag: "Allow", length: null });
  });

  it("are refused with a value HTTP does not permit, or a name that is not a token, or twice", () => {
    for (const h of [
      [["user-agent", "a\u000bb"]],
      [["user-agent", "a\u007fb"]],
      [["user-agent", "aéb"]],
      [["user-agent", "a\u0000b"]],
      [["user-agent", "a\rb"]],
      [[":path", "/x"]],
      [["Bad Name", "x"]],
      [
        ["accept", "a"],
        ["Accept", "b"],
      ],
    ] as Array<Array<[string, string]>>) {
      expect(why(post(h)), JSON.stringify(h)).toBe("header");
    }
    expect(why(post([["user-agent", "git/2.47\tx"]]))).toContain("allowed");
  });

  it("are refused when a second Host names another host, or the host in another case", () => {
    expect(
      why(
        post([
          ["Host", "github.com"],
          ["Host", "example.com"],
        ]),
      ),
    ).not.toContain("allowed");
    expect(why(post([["Host", "GitHub.com"]]))).toBe("host");
    expect(why(post([["Host", "github.com"]]))).toContain("allowed");
  });

  it("drop any header the row does not keep", () => {
    expect(
      why(
        post([
          ["x-custom", "1"],
          ["cookie", "a"],
          ["authorization", "Bearer x"],
        ]),
      ),
    ).toBe("allowed: []");
  });
});

describe("the rest of what the decision refuses", () => {
  it("a URL past its length", () => {
    const d = Gate.decide(props({ host: "api.github.com" }), {
      method: "GET",
      url: `https://api.github.com/${"a".repeat(Gate.URL_MAX)}`,
      headers: [],
    });
    expect(d._tag === "Deny" && d.reason).toBe("url");
    expect(d._tag === "Deny" && d.denial.path.length).toBeLessThanOrEqual(Gate.DENIAL_TEXT);
  });

  it("names a URL with no scheme by all of it", () => {
    const d = Gate.decide(props(), { method: "GET", url: "/secret/token/here", headers: [] });
    expect(d._tag === "Deny" && d.denial.path).toBe("/secret/token/here");
  });

  it("props with a key or nonce empty or past 256, or a repository named . or ..", () => {
    for (const bad of [
      { ...props(), key: "k".repeat(257) },
      { ...props(), nonce: "" },
      { ...props(), nonce: "n".repeat(257) },
      { ...props(), repo: "owner/.." },
      { ...props(), repo: "owner/." },
    ]) {
      const d = Gate.decide(bad, { method: "GET", url: "https://github.com/x", headers: [] });
      expect(d._tag === "Deny" && d.reason, JSON.stringify(bad).slice(0, 80)).toBe("props");
    }
    expect(
      Gate.decodeProps({ ...props(), key: "k".repeat(256), nonce: "n".repeat(256) }),
    ).toBeDefined();
  });

  it("TRACK, and an escaped DEL or control byte in a path", () => {
    const p = props({ host: "api.github.com" });
    const why = (method: string, path: string) => {
      const d = Gate.decide(p, { method, url: `https://api.github.com${path}`, headers: [] });
      return d._tag === "Deny" ? d.reason : "allowed";
    };
    expect(why("TRACK", "/x")).toBe("method");
    for (const e of ["%7f", "%7F", "%01", "%1f", "%0a"])
      expect(why("GET", `/a${e}b`), e).toBe("encoding");
  });

  it("matches .git in any case, and the publisher's repository in any case", () => {
    expect(
      Gate.decide(props(), {
        method: "GET",
        url: "https://github.com/owner/repo.GIT/info/refs?service=git-upload-pack",
        headers: [],
      }),
    ).toMatchObject({ _tag: "Allow", row: "1" });
    expect(
      Gate.decide(props({ role: "publisher", phase: "publishing", host: "api.github.com" }), {
        method: "POST",
        url: "https://api.github.com/repos/OWNER/repo/git/blobs",
        headers: [],
      }),
    ).toMatchObject({ _tag: "Allow", row: "P3" });
  });
});
