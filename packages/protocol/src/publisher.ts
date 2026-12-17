// What the Publisher is handed and what it hands back, through its mailbox: its spec in
// (`GET /spec`), its report out (`result.json`).
//
// - Publishing: import the job's bundle, check it, and create its result as blobs, trees and
//   commits in the job's repository; report the new head, or why it was rejected.
// - Push: push a head created in the job's repository to a fork's branch, leased on the branch's
//   head as it was; report whether it was pushed.
//
// The runner writes the spec and reads the report; both are decoded strictly all the same, from
// text within a bound: exactly their fields, every id a full hex id, every name checked as the gate
// checks it, every list bounded. A spec or report that is not exactly one fails closed.
import type { Update } from "./protocol.ts";

/** The most a spec's or a report's text may hold, in UTF-8 bytes. */
export const SPEC_MAX = 16 * 1024;
export const REPORT_MAX = 16 * 1024;
/** The most a rejection's reason may hold, in UTF-8 bytes, as a job's message. */
export const REASON_MAX = 8 * 1024;
/** The bundle's parts: the mailbox takes at most 32. */
export const PARTS_MAX = 32;
/** The refs a publishing phase fetches: the trunk, the PR's head, the layer below. */
export const FETCH_MAX = 3;
/** The highest PR number GitHub's API takes. */
const PR_MAX = 2 ** 31 - 1;

/** A ref fetched through the read row, and the commit it must be at once fetched. */
export interface Fetched {
  readonly ref: string;
  readonly sha: string;
}

/** A publishing phase's spec. */
export interface PublishingSpec {
  readonly phase: "publishing";
  /** The job's repository, `owner/name`. */
  readonly repo: string;
  readonly pr: number;
  readonly task: "fix" | "rebase";
  /** The PR's head the job started from. */
  readonly head: string;
  /** A rebase's: the commit it goes onto. A fix's: none. */
  readonly onto: string | null;
  /** A stack layer's rebase: the layer below as it was, where the PR's own changes start. */
  readonly upstream: string | null;
  /** A rebase's: whether it may merge instead. A fix's: none. */
  readonly update: Update | null;
  /** What it fetches before the bundle: every commit the bundle builds on. */
  readonly fetch: ReadonlyArray<Fetched>;
  /** The SHA-256 of each of the bundle's parts, in order. */
  readonly parts: ReadonlyArray<string>;
}

/** A fork push's spec. */
export interface PushSpec {
  readonly phase: "push";
  /** The job's repository, `owner/name`, where `ref` holds `after`. */
  readonly repo: string;
  readonly pr: number;
  /** The fork, `owner/name`, as the runner read it from GitHub right before this phase. */
  readonly fork: string;
  /** The fork's branch, pushed to. */
  readonly branch: string;
  /** The branch's head as it was: the push is leased on it. */
  readonly before: string;
  /** The head pushed, created in the job's repository. */
  readonly after: string;
  /** The ref of the job's repository that holds `after`, fetched through the read row. */
  readonly ref: string;
}

export type PublisherSpec = PublishingSpec | PushSpec;

/** A publishing phase's report: the head it created, or why the result was rejected. */
export type PublishReport =
  | { readonly _tag: "Created"; readonly created: string }
  | { readonly _tag: "Rejected"; readonly reason: string };

/** A push's report: pushed, or why not. */
export type PushReport =
  | { readonly _tag: "Pushed" }
  | { readonly _tag: "Rejected"; readonly reason: string };

export type Decoded<A> =
  | { readonly _tag: "Decoded"; readonly value: A }
  | { readonly _tag: "Invalid"; readonly reason: string };

const invalid = (reason: string) => ({ _tag: "Invalid", reason }) as const;
const decoded = <A>(value: A) => ({ _tag: "Decoded", value }) as const;

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);
/** Exactly `keys`, every one present: no more, no fewer. */
const exactly = (u: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  Object.keys(u).length === keys.length && keys.every((k) => Object.hasOwn(u, k));

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** A commit's id: full, lowercase hex, and not all zeros, which git reads as no commit. */
export const isOid = (u: unknown): u is string =>
  typeof u === "string" && OID.test(u) && !/^0+$/.test(u);
const SHA256 = /^[0-9a-f]{64}$/;

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
/** `owner/name`, each as the gate checks it. */
export const isRepo = (u: unknown): u is string => {
  if (typeof u !== "string") return false;
  const [owner = "", name = "", more] = u.split("/");
  return (
    more === undefined && OWNER.test(owner) && NAME.test(name) && name !== "." && name !== ".."
  );
};

/**
 * A branch's name, as `git check-ref-format --branch` takes it, held to printable ASCII and 255
 * bytes: no `:` (a lease could not be split), no component led by `.` or ended by `.lock`, no
 * `..`, `@{`, `//`, or a lone `@`, and no leading `-` or trailing `/` or `.`.
 */
export const isBranch = (u: unknown): u is string => {
  if (typeof u !== "string" || u.length === 0 || u.length > 255) return false;
  if (!/^[\x21-\x7e]+$/.test(u) || /[:?*[\\^~]/.test(u)) return false;
  if (u === "@" || u.startsWith("-") || u.includes("..") || u.includes("@{") || u.includes("//"))
    return false;
  if (u.endsWith("/") || u.endsWith(".")) return false;
  return u.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
};

/** A full ref: `refs/` and a branch's name after it, of at least two components. */
export const isRef = (u: unknown): u is string =>
  typeof u === "string" &&
  u.startsWith("refs/") &&
  isBranch(u.slice("refs/".length)) &&
  u.split("/").length >= 3;

const isPr = (u: unknown): u is number =>
  Number.isSafeInteger(u) && (u as number) >= 1 && (u as number) <= PR_MAX;

const UPDATES: ReadonlyArray<unknown> = [
  "rebase",
  "either",
  "merge",
] satisfies ReadonlyArray<Update>;

/** UTF-8 bytes of `text`. */
const bytes = (text: string) => new TextEncoder().encode(text).length;

/** JSON text within `max` bytes, parsed; else why not. */
const parsed = (text: string, max: number, what: string): Decoded<unknown> => {
  if (bytes(text) > max) return invalid(`${what} past ${max} bytes`);
  try {
    return decoded(JSON.parse(text) as unknown);
  } catch {
    return invalid(`${what} is not JSON`);
  }
};

const PUBLISHING = [
  "phase",
  "repo",
  "pr",
  "task",
  "head",
  "onto",
  "upstream",
  "update",
  "fetch",
  "parts",
];
const PUSH = ["phase", "repo", "pr", "fork", "branch", "before", "after", "ref"];

/** The spec in `text`, exactly one of a phase's; else why not. */
export const decodeSpec = (text: string): Decoded<PublisherSpec> => {
  const p = parsed(text, SPEC_MAX, "the spec");
  if (p._tag === "Invalid") return p;
  const u = p.value;
  if (!isObject(u)) return invalid("the spec is not an object");
  if (u.phase === "publishing") return publishing(u);
  if (u.phase === "push") return push(u);
  return invalid("the spec's phase");
};

const publishing = (u: Record<string, unknown>): Decoded<PublishingSpec> => {
  if (!exactly(u, PUBLISHING)) return invalid("the spec's fields");
  if (!isRepo(u.repo)) return invalid("the spec's repository");
  if (!isPr(u.pr)) return invalid("the spec's PR");
  if (!isOid(u.head)) return invalid("the spec's head");
  if (u.task === "fix") {
    if (u.onto !== null || u.upstream !== null || u.update !== null)
      return invalid("a fix's spec names a base");
  } else if (u.task === "rebase") {
    if (!isOid(u.onto)) return invalid("the spec's onto");
    if (!(u.upstream === null || isOid(u.upstream))) return invalid("the spec's upstream");
    if (!UPDATES.includes(u.update)) return invalid("the spec's update");
  } else return invalid("the spec's task");
  const fetch = u.fetch;
  if (!Array.isArray(fetch) || fetch.length === 0 || fetch.length > FETCH_MAX)
    return invalid("the spec's fetch");
  const refs = new Set<string>();
  for (const f of fetch) {
    if (!isObject(f) || !exactly(f, ["ref", "sha"]) || !isRef(f.ref) || !isOid(f.sha))
      return invalid("the spec's fetch");
    if (refs.has(f.ref)) return invalid("the spec fetches a ref twice");
    refs.add(f.ref);
  }
  const parts = u.parts;
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > PARTS_MAX)
    return invalid("the spec's parts");
  if (!parts.every((h) => typeof h === "string" && SHA256.test(h)))
    return invalid("the spec's parts");
  return decoded(u as unknown as PublishingSpec);
};

const push = (u: Record<string, unknown>): Decoded<PushSpec> => {
  if (!exactly(u, PUSH)) return invalid("the spec's fields");
  if (!isRepo(u.repo) || !isRepo(u.fork)) return invalid("the spec's repository or fork");
  if (!isPr(u.pr)) return invalid("the spec's PR");
  if (!isBranch(u.branch)) return invalid("the spec's branch");
  if (!isOid(u.before) || !isOid(u.after)) return invalid("the spec's lease");
  if (u.before === u.after) return invalid("the spec pushes the head the branch has");
  if (!isRef(u.ref) || u.ref.startsWith("refs/heads/")) return invalid("the spec's ref");
  return decoded(u as unknown as PushSpec);
};

/** A reason a report may carry: text within `REASON_MAX` bytes, with no NUL. */
const isReason = (u: unknown): u is string =>
  typeof u === "string" && u.length > 0 && !u.includes("\0") && bytes(u) <= REASON_MAX;

/** A publishing phase's report in `text`, exactly one; else why not. */
export const decodePublishReport = (text: string): Decoded<PublishReport> => {
  const p = parsed(text, REPORT_MAX, "the report");
  if (p._tag === "Invalid") return p;
  const u = p.value;
  if (!isObject(u)) return invalid("the report is not an object");
  if (u._tag === "Created")
    return exactly(u, ["_tag", "created"]) && isOid(u.created)
      ? decoded(u as unknown as PublishReport)
      : invalid("the report's head");
  if (u._tag === "Rejected")
    return exactly(u, ["_tag", "reason"]) && isReason(u.reason)
      ? decoded(u as unknown as PublishReport)
      : invalid("the report's reason");
  return invalid("the report's outcome");
};

/** A push's report in `text`, exactly one; else why not. */
export const decodePushReport = (text: string): Decoded<PushReport> => {
  const p = parsed(text, REPORT_MAX, "the report");
  if (p._tag === "Invalid") return p;
  const u = p.value;
  if (!isObject(u)) return invalid("the report is not an object");
  if (u._tag === "Pushed")
    return exactly(u, ["_tag"]) ? decoded({ _tag: "Pushed" }) : invalid("the report's fields");
  if (u._tag === "Rejected")
    return exactly(u, ["_tag", "reason"]) && isReason(u.reason)
      ? decoded(u as unknown as PushReport)
      : invalid("the report's reason");
  return invalid("the report's outcome");
};
