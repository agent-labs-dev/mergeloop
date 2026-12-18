// What a container may reach through the gate: one table, a row per host and use, with a reason
// each. A request that no row allows is denied. Rows are data; `decide.ts` reads them.
import { OUTPUT_FILES, PARTS_MAX, RESULT_FILE } from "@mergeloop/protocol";

/** The job's own container, or the publisher of one of its phases. */
export type Role = "job" | "publisher";
/** The publisher runs once per phase; a fork's push is a phase of its own. */
export type Phase = "preparing" | "publishing" | "push";
/** The token the gate injects on a request a row allows, within the row's window. */
export type Credential = "read" | "write";

export const INTERNAL = {
  job: "job.mergeloop.internal",
  models: "models.mergeloop.internal",
  artifacts: "artifacts.mergeloop.internal",
} as const;

/** Whose repository a git or Git Data path must name, compared case-folded. */
export type RepoOf = "job" | "other" | "fork";

export type Pattern =
  | { readonly _tag: "Any" }
  | { readonly _tag: "Prefix"; readonly prefix: string }
  | { readonly _tag: "Exact"; readonly path: string }
  /** `prefix` followed by one of `names`, and nothing more. */
  | { readonly _tag: "OneOf"; readonly prefix: string; readonly names: ReadonlyArray<string> }
  /** `/{owner}/{repo}(.git)?/{tail}`. */
  | { readonly _tag: "Git"; readonly repo: RepoOf; readonly tail: string }
  /** `/repos/{owner}/{repo}/git/{kind}`, for the job's repository. */
  | { readonly _tag: "GitData"; readonly kinds: ReadonlyArray<string> };

export type Query =
  | { readonly _tag: "None" }
  /** Kept as sent: a signed URL's query is its signature. */
  | { readonly _tag: "Any" }
  | { readonly _tag: "Exact"; readonly values: ReadonlyArray<string> };

export interface Route {
  readonly methods: ReadonlyArray<string>;
  readonly pattern: Pattern;
  readonly query: Query;
}

export interface Row {
  readonly id: string;
  readonly role: Role;
  readonly scheme: "https:" | "http:";
  readonly hosts: ReadonlyArray<string>;
  readonly routes: ReadonlyArray<Route>;
  /** A job's row only for a job with an agent. */
  readonly agentOnly: boolean;
  /** A publisher's row only in these phases. */
  readonly phases: ReadonlyArray<Phase>;
  readonly credential: Credential | null;
  /**
   * Whether a path's first segment may be a scoped package's name, `@{scope}%2f{name}`, as npm
   * writes it. The only place any row allows an encoded `/`; see `decide.ts` for its grammar.
   */
  readonly scopedNames: boolean;
  /**
   * The request headers kept, each value checked. Every other is dropped: `authorization` on
   * every external row, and the framing and hop-by-hop headers on all, which the platform sets for
   * the body it sends.
   */
  readonly headers: ReadonlyArray<string>;
  /** Headers a client is known to send that the row drops, each with why. */
  readonly dropped: Readonly<Record<string, string>>;
  readonly why: string;
}

const NONE: Query = { _tag: "None" };
const ANY_QUERY: Query = { _tag: "Any" };
const ALL_PHASES: ReadonlyArray<Phase> = ["preparing", "publishing", "push"];

const READ_HEADERS = [
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "if-modified-since",
  "if-none-match",
  "range",
  "user-agent",
];
const GIT_HEADERS = [...READ_HEADERS, "content-encoding", "content-type", "git-protocol"];
const BODY_HEADERS = ["accept", "content-type", "user-agent"];

/** GET and HEAD of any path, the query kept. */
const reads = (methods: ReadonlyArray<string> = ["GET", "HEAD"]): ReadonlyArray<Route> => [
  { methods, pattern: { _tag: "Any" }, query: ANY_QUERY },
];

/** git's smart HTTP for one service on one repository. */
const git = (repo: RepoOf, service: "upload-pack" | "receive-pack"): ReadonlyArray<Route> => [
  {
    methods: ["GET"],
    pattern: { _tag: "Git", repo, tail: "info/refs" },
    query: { _tag: "Exact", values: [`service=git-${service}`] },
  },
  { methods: ["POST"], pattern: { _tag: "Git", repo, tail: `git-${service}` }, query: NONE },
];

const external = (
  row: Pick<Row, "id" | "role" | "hosts" | "routes" | "why"> & Partial<Row>,
): Row => ({
  scheme: "https:",
  agentOnly: false,
  phases: row.role === "publisher" ? ALL_PHASES : [],
  credential: null,
  scopedNames: false,
  headers: READ_HEADERS,
  dropped: {},
  ...row,
});

const mailbox = (
  extra: ReadonlyArray<string>,
  files: ReadonlyArray<string>,
): ReadonlyArray<Route> => [
  { methods: ["GET"], pattern: { _tag: "Exact", path: "/jobs/self/spec" }, query: NONE },
  {
    methods: ["POST"],
    pattern: { _tag: "OneOf", prefix: "/jobs/self/", names: ["done", ...extra] },
    query: NONE,
  },
  {
    methods: ["POST"],
    pattern: { _tag: "OneOf", prefix: "/jobs/self/files/", names: files },
    query: NONE,
  },
];

export const ROWS: ReadonlyArray<Row> = [
  external({
    id: "1",
    role: "job",
    hosts: ["github.com"],
    routes: git("job", "upload-pack"),
    credential: "read",
    headers: GIT_HEADERS,
    why: "the job fetches its repository, with the read token while its fetch window is open",
  }),
  external({
    id: "1b",
    role: "job",
    hosts: ["github.com"],
    routes: git("other", "upload-pack"),
    agentOnly: true,
    headers: GIT_HEADERS,
    why: "git dependencies of the code under test, without a token",
  }),
  external({
    id: "2",
    role: "job",
    hosts: ["api.github.com"],
    routes: reads(["GET"]),
    agentOnly: true,
    why: "read-only use by build scripts, without a token",
  }),
  external({
    id: "3",
    role: "job",
    hosts: [
      "codeload.github.com",
      "objects.githubusercontent.com",
      "raw.githubusercontent.com",
      "release-assets.githubusercontent.com",
    ],
    routes: reads(),
    agentOnly: true,
    why: "tarballs and releases, their signed queries kept",
  }),
  external({
    id: "4",
    role: "job",
    hosts: ["registry.npmjs.org", "registry.yarnpkg.com"],
    routes: reads(),
    agentOnly: true,
    scopedNames: true,
    why: "npm packages; npm asks for a scoped package as `@scope%2fname`",
  }),
  external({
    id: "4b",
    role: "job",
    hosts: ["repo.yarnpkg.com", "nodejs.org"],
    routes: reads(),
    agentOnly: true,
    why: "Node's releases and Yarn's own; no scoped names, so no encoded slash",
  }),
  external({
    id: "5",
    role: "job",
    hosts: ["pypi.org", "files.pythonhosted.org"],
    routes: reads(),
    agentOnly: true,
    why: "Python packages",
  }),
  external({
    id: "6",
    role: "job",
    hosts: ["proxy.golang.org", "sum.golang.org"],
    routes: reads(),
    agentOnly: true,
    why: "Go modules and their checksums",
  }),
  external({
    id: "7",
    role: "job",
    hosts: ["storage.googleapis.com"],
    routes: [
      {
        methods: ["GET"],
        pattern: { _tag: "Prefix", prefix: "/proxy-golang-org-prod/" },
        query: ANY_QUERY,
      },
    ],
    agentOnly: true,
    why: "Go's large modules, where proxy.golang.org redirects; no other bucket",
  }),
  external({
    id: "8",
    role: "job",
    hosts: ["index.crates.io", "static.crates.io", "static.rust-lang.org", "crates.io"],
    routes: reads(),
    agentOnly: true,
    why: "Rust crates and toolchains",
  }),
  {
    id: "9",
    role: "job",
    scheme: "http:",
    hosts: [INTERNAL.job],
    routes: mailbox([], OUTPUT_FILES),
    agentOnly: false,
    phases: [],
    credential: null,
    scopedNames: false,
    dropped: {},
    headers: BODY_HEADERS,
    why: "the mailbox: the spec in, the output files and done out",
  },
  {
    id: "10",
    role: "job",
    scheme: "http:",
    hosts: [INTERNAL.models],
    routes: [
      {
        methods: ["POST"],
        pattern: {
          _tag: "OneOf",
          prefix: "/anthropic/v1/",
          names: ["messages", "messages/count_tokens"],
        },
        query: { _tag: "Exact", values: ["", "beta=true"] },
      },
      { methods: ["HEAD"], pattern: { _tag: "Exact", path: "/anthropic/api/hello" }, query: NONE },
      { methods: ["POST"], pattern: { _tag: "Exact", path: "/openai/v1/responses" }, query: NONE },
    ],
    agentOnly: true,
    phases: [],
    credential: null,
    scopedNames: false,
    dropped: {
      connection: "hop-by-hop: it ends at the gate",
      "content-length": "framing: the platform sets it for the body it sends",
      host: "the gate's own: the upstream is named by the row",
    },
    // What the pinned CLIs were recorded sending (`test/fixtures/cli-headers.json`), and those the
    // Rust proxy forwards. The proxy checks the job's token and every header's value itself.
    headers: [
      ...BODY_HEADERS,
      "accept-encoding",
      "authorization",
      "x-api-key",
      // Claude Code.
      "anthropic-beta",
      "anthropic-dangerous-direct-browser-access",
      "anthropic-version",
      "x-app",
      "x-claude-code-session-id",
      "x-stainless-arch",
      "x-stainless-lang",
      "x-stainless-os",
      "x-stainless-package-version",
      "x-stainless-retry-count",
      "x-stainless-runtime",
      "x-stainless-runtime-version",
      "x-stainless-timeout",
      // Codex, its lighter request mode's included.
      "originator",
      "session-id",
      "thread-id",
      "x-client-request-id",
      "x-codex-beta-features",
      "x-codex-exclude",
      "x-codex-turn-metadata",
      "x-codex-window-id",
      "x-openai-internal-codex-responses-lite",
      // What the Rust proxy forwards for earlier versions of Codex.
      "openai-beta",
      "session_id",
    ],
    why: "the model proxy, for the agent's CLI",
  },
  external({
    id: "P1",
    role: "publisher",
    hosts: ["github.com"],
    routes: git("job", "upload-pack"),
    credential: "read",
    headers: GIT_HEADERS,
    why: "the publisher fetches the job's repository, with the read token until it reports fetched",
  }),
  external({
    id: "P2",
    role: "publisher",
    hosts: ["github.com"],
    routes: git("fork", "receive-pack"),
    phases: ["push"],
    credential: "write",
    headers: GIT_HEADERS,
    why: "the push to the fork re-read right before the step, and to no other repository",
  }),
  external({
    id: "P3",
    role: "publisher",
    hosts: ["api.github.com"],
    routes: [
      {
        methods: ["POST"],
        pattern: { _tag: "GitData", kinds: ["blobs", "trees", "commits"] },
        query: NONE,
      },
    ],
    phases: ["preparing", "publishing"],
    credential: "write",
    headers: [...BODY_HEADERS, "x-github-api-version"],
    why: "creating blobs, trees and commits in the job's repository, from fetched to the report; never a ref",
  }),
  {
    id: "P4",
    role: "publisher",
    scheme: "http:",
    hosts: [INTERNAL.job],
    routes: mailbox(["fetched"], [RESULT_FILE]),
    agentOnly: false,
    phases: ALL_PHASES,
    credential: null,
    scopedNames: false,
    dropped: {},
    headers: BODY_HEADERS,
    why: "the publisher's mailbox: its spec in, fetched, its report as `result.json`, done",
  },
  {
    id: "P5",
    role: "publisher",
    scheme: "http:",
    hosts: [INTERNAL.artifacts],
    routes: [
      {
        methods: ["GET"],
        pattern: {
          _tag: "OneOf",
          prefix: "/jobs/self/bundle/",
          names: Array.from({ length: PARTS_MAX }, (_, i) => String(i)),
        },
        query: NONE,
      },
    ],
    agentOnly: false,
    phases: ["publishing"],
    credential: null,
    scopedNames: false,
    dropped: {},
    headers: ["accept", "user-agent"],
    why: "the job's bundle parts, to import and check",
  },
];

/** What the platform bound to the intercept: never anything the container sent. */
export interface Props {
  readonly role: Role;
  /** The runner's key and the attempt's nonce. */
  readonly key: string;
  readonly nonce: string;
  /** The host the intercept was registered for: lowercase, no trailing dot. */
  readonly host: string;
  /** The job's repository, `owner/name`. */
  readonly repo: string;
  readonly agent: boolean;
  /** A publisher's phase; a job has none. */
  readonly phase?: Phase;
  /** The fork, re-read right before a push phase; only then. */
  readonly fork?: string;
}

/** What a run's windows and the credentials it needs depend on: its role, and a Publisher's phase. */
export type RunOf = Pick<Props, "role" | "phase">;

/** The rows open to a container with these props, on any host. */
export const rowsFor = (p: Props): ReadonlyArray<Row> =>
  ROWS.filter(
    (r) =>
      r.role === p.role &&
      (r.role === "job"
        ? p.agent || !r.agentOnly
        : p.phase !== undefined && r.phases.includes(p.phase)),
  );
