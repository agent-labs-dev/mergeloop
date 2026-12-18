// What the Publisher is handed and what it hands back, through its mailbox: its spec in
// (`GET /spec`), its report out (`result.json`).
//
// - Preparing: try a rebase's replay onto its base in the object store, with no agent; report the
//   new head when it is clean, `Conflict` to hand it to the JobBox, or why it was rejected when
//   nothing is left once rebased or its creation refused it.
// - Publishing: import the job's bundle, check it, and create its result as blobs, trees and
//   commits in the job's repository; report the new head, or why it was rejected.
// - Push: push a head created in the job's repository to a fork's branch, leased on the branch's
//   head as it was; report whether it was pushed.
//
// The runner writes the spec and reads the report; both are decoded strictly all the same, from
// text within a bound: exactly their fields, every id a full hex id, every name checked as the gate
// checks it, every list bounded. A spec or report that is not exactly one fails closed.
import { isBranch } from "@mergeloop/core";
import type { Update } from "./protocol.ts";

/** The most a spec's text may hold, in UTF-8 bytes. */
export const SPEC_MAX = 16 * 1024;
/** The most a rejection's reason may hold, in UTF-8 bytes, as a job's message. */
export const REASON_MAX = 8 * 1024;
/**
 * The most a report's text may hold: any reason within `REASON_MAX`, each byte escaped at worst
 * into six by JSON, and the rest of the report. So every report `encodeReport` makes decodes.
 */
export const REPORT_MAX = 6 * REASON_MAX + 1024;
/** The bundle's parts: the mailbox takes at most 32. */
export const PARTS_MAX = 32;
/** The highest PR number GitHub's API takes. */
const PR_MAX = 2 ** 31 - 1;

/**
 * The refs a publishing phase fetches through the read row, by what each must then be at: `head`
 * at the spec's `head` (the PR's branch, or `refs/pull/<n>/head` for a fork), `onto` at its `onto`
 * (the trunk), `upstream` at its `baseSha` (the layer below's branch), which holds its `upstream`.
 * One for each commit the spec names, and none other.
 */
export interface Refs {
  readonly head: string;
  readonly onto: string | null;
  readonly upstream: string | null;
}

/** The ref a fork's push fetches its head from, which the runner makes: the Rust's own name. */
export const publishRef = (pr: number) => `refs/mergepatrol/publish/${pr}`;

/** A rebase's preparing phase's spec: what it replays, onto what, fetched by which refs. */
export interface PreparingSpec {
  readonly phase: "preparing";
  /** The job's repository, `owner/name`. */
  readonly repo: string;
  readonly pr: number;
  /** The PR's head the job started from. */
  readonly head: string;
  /** The commit it goes onto. */
  readonly onto: string;
  /** A stack layer's: the layer below as it was, where the PR's own changes start. */
  readonly upstream: string | null;
  /**
   * A stack layer's: the commit its `refs.upstream`, the layer below's branch, is pinned at, of
   * which `upstream` is an ancestor (the same commit, or one before commits added to that layer).
   */
  readonly baseSha: string | null;
  /** Whether it may merge instead. */
  readonly update: Update;
  /** The refs it fetches, each for a commit the spec names. */
  readonly refs: Refs;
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
  /** A stack layer's rebase: the commit its `refs.upstream` is pinned at, as the preparing spec's. */
  readonly baseSha: string | null;
  /** A rebase's: whether it may merge instead. A fix's: none. */
  readonly update: Update | null;
  /** The refs it fetches before the bundle, each for a commit the spec names. */
  readonly refs: Refs;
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
  /** The branch's head the job was started for: the push is leased on it. */
  readonly before: string;
  /** The head pushed, created in the job's repository. */
  readonly after: string;
  /** `publishRef(pr)`, which holds `after` in the job's repository: fetched through the read row. */
  readonly ref: string;
}

export type PublisherSpec = PreparingSpec | PublishingSpec | PushSpec;

/**
 * A preparing phase's report: the clean replay's head, a conflict for the JobBox to resolve, or why
 * the replay was rejected with no agent.
 */
export type PrepareReport =
  | { readonly _tag: "Clean"; readonly created: string }
  | { readonly _tag: "Conflict" }
  | { readonly _tag: "Rejected"; readonly reason: string };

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

/** A branch's name, as `git check-ref-format --branch` takes it (`@mergeloop/core`). */
export { isBranch };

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
  "baseSha",
  "update",
  "refs",
  "parts",
];
const PUSH = ["phase", "repo", "pr", "fork", "branch", "before", "after", "ref"];
const PREPARING = ["phase", "repo", "pr", "head", "onto", "upstream", "baseSha", "update", "refs"];

/** The spec in `text`, exactly one of a phase's; else why not. */
export const decodeSpec = (text: string): Decoded<PublisherSpec> => {
  const p = parsed(text, SPEC_MAX, "the spec");
  if (p._tag === "Invalid") return p;
  const u = p.value;
  if (!isObject(u)) return invalid("the spec is not an object");
  if (u.phase === "preparing") return preparing(u);
  if (u.phase === "publishing") return publishing(u);
  if (u.phase === "push") return push(u);
  return invalid("the spec's phase");
};

/** Why the spec's refs are not one for each commit it names, and none other, if they are not. */
const refsInvalid = (u: Record<string, unknown>): string | undefined => {
  const refs = u.refs;
  if (!isObject(refs) || !exactly(refs, ["head", "onto", "upstream"]) || !isRef(refs.head))
    return "the spec's refs";
  // A ref for each commit named, and none for one that is not.
  if (
    (refs.onto === null) !== (u.onto === null) ||
    (refs.upstream === null) !== (u.upstream === null)
  )
    return "the spec's refs";
  if (
    !(refs.onto === null || isRef(refs.onto)) ||
    !(refs.upstream === null || isRef(refs.upstream))
  )
    return "the spec's refs";
  const named = [refs.head, refs.onto, refs.upstream].filter((r) => r !== null);
  if (new Set(named).size !== named.length) return "the spec fetches a ref twice";
  return undefined;
};

/** Why a rebase's base is not one, if it is not: what it goes onto, the layer below, its update. */
const baseInvalid = (u: Record<string, unknown>): string | undefined => {
  if (!isOid(u.onto)) return "the spec's onto";
  if (!(u.upstream === null || isOid(u.upstream))) return "the spec's upstream";
  // The layer below's branch is pinned at `baseSha`, named exactly with an upstream.
  if (u.upstream === null ? u.baseSha !== null : !isOid(u.baseSha)) return "the spec's baseSha";
  if (!UPDATES.includes(u.update)) return "the spec's update";
  return undefined;
};

const preparing = (u: Record<string, unknown>): Decoded<PreparingSpec> => {
  if (!exactly(u, PREPARING)) return invalid("the spec's fields");
  if (!isRepo(u.repo)) return invalid("the spec's repository");
  if (!isPr(u.pr)) return invalid("the spec's PR");
  if (!isOid(u.head)) return invalid("the spec's head");
  const base = baseInvalid(u) ?? refsInvalid(u);
  if (base !== undefined) return invalid(base);
  return decoded(u as unknown as PreparingSpec);
};

const publishing = (u: Record<string, unknown>): Decoded<PublishingSpec> => {
  if (!exactly(u, PUBLISHING)) return invalid("the spec's fields");
  if (!isRepo(u.repo)) return invalid("the spec's repository");
  if (!isPr(u.pr)) return invalid("the spec's PR");
  if (!isOid(u.head)) return invalid("the spec's head");
  if (u.task === "fix") {
    if (u.onto !== null || u.upstream !== null || u.baseSha !== null || u.update !== null)
      return invalid("a fix's spec names a base");
  } else if (u.task === "rebase") {
    const base = baseInvalid(u);
    if (base !== undefined) return invalid(base);
  } else return invalid("the spec's task");
  const refsBad = refsInvalid(u);
  if (refsBad !== undefined) return invalid(refsBad);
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
  if (u.fork.toLowerCase() === u.repo.toLowerCase())
    return invalid("the spec's fork is its repository");
  if (!isPr(u.pr)) return invalid("the spec's PR");
  if (!isBranch(u.branch)) return invalid("the spec's branch");
  if (!isOid(u.before) || !isOid(u.after)) return invalid("the spec's lease");
  if (u.before === u.after) return invalid("the spec pushes the head the branch has");
  if (u.ref !== publishRef(u.pr)) return invalid("the spec's ref");
  return decoded(u as unknown as PushSpec);
};

/** A reason a report may carry: text within `REASON_MAX` bytes, with no NUL. */
const isReason = (u: unknown): u is string =>
  typeof u === "string" && u.length > 0 && !u.includes("\0") && bytes(u) <= REASON_MAX;

/**
 * `text` as a report may carry it: each NUL as U+FFFD, and past `REASON_MAX` bytes cut where a
 * character ends, saying how many bytes were left out. What it makes, `isReason` takes.
 */
export const reasonWithin = (text: string): string => {
  const whole = (text === "" ? "rejected" : text).replaceAll("\0", "\uFFFD");
  const b = new TextEncoder().encode(whole);
  if (b.length <= REASON_MAX) return whole;
  const kept = (n: number) => ` … (${b.length - n} bytes left out)`;
  // The longest start, ended at a character, that leaves room for saying what was cut.
  let n = REASON_MAX - bytes(kept(0)) - 4;
  while (n > 0 && ((b[n] as number) & 0xc0) === 0x80) n--;
  return `${new TextDecoder().decode(b.subarray(0, n))}${kept(n)}`;
};

/** A report as its text: whatever it holds, a reason made by `reasonWithin` decodes again. */
export const encodeReport = (report: PrepareReport | PublishReport | PushReport): string =>
  JSON.stringify(
    report._tag === "Rejected" ? { ...report, reason: reasonWithin(report.reason) } : report,
  );

/** A preparing phase's report in `text`, exactly one; else why not. */
export const decodePrepareReport = (text: string): Decoded<PrepareReport> => {
  const p = parsed(text, REPORT_MAX, "the report");
  if (p._tag === "Invalid") return p;
  const u = p.value;
  if (!isObject(u)) return invalid("the report is not an object");
  if (u._tag === "Clean")
    return exactly(u, ["_tag", "created"]) && isOid(u.created)
      ? decoded(u as unknown as PrepareReport)
      : invalid("the report's head");
  if (u._tag === "Conflict")
    return exactly(u, ["_tag"]) ? decoded({ _tag: "Conflict" }) : invalid("the report's fields");
  if (u._tag === "Rejected")
    return exactly(u, ["_tag", "reason"]) && isReason(u.reason)
      ? decoded(u as unknown as PrepareReport)
      : invalid("the report's reason");
  return invalid("the report's outcome");
};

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
