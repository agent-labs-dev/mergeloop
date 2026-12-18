// What a job is, as the runner holds it: the request, what GitHub says of the PR, the job derived
// from that, and the runner's key. What is fetched and whether an agent runs come from GitHub's
// record of the PR, never from the request.
import { isBranch } from "@mergeloop/core";
import { Task as SpecTask } from "@mergeloop/protocol";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

/** A JSON value: all a request's settings can hold. */
export type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

/** Whose model the agent runs: the job spec's `provider`. */
export type Provider = "anthropic" | "openai" | "openrouter";

/**
 * What the job's spec takes from the repo's and the workspace's configuration, as the Rust's
 * `job_spec` reads it: the agent's provider, model and effort for this job's task (the task's own
 * model over the default, as `AgentSettings::model` picks it), the repo's verify commands, the
 * workspace's settings page a failure links to (none for a fork's PR), and whether the workspace's
 * credential for the provider is a ChatGPT plan (the Rust's `on_plan`), which only OpenAI's is.
 */
// A type, not an interface: a request is JSON, and only a type literal is one by its shape.
export type Settings = {
  readonly provider: Provider;
  readonly model: string;
  readonly effort: string;
  readonly verify: ReadonlyArray<string>;
  readonly settingsUrl: string | null;
  readonly onPlan: boolean;
};

/** The longest model name and effort a request names, in bytes of UTF-8. */
export const MODEL_MAX = 256;
export const EFFORT_MAX = 64;
/** The most verify commands a request names, and the longest of each in bytes of UTF-8. */
export const VERIFY_MAX = 32;
export const COMMAND_MAX = 4096;
/** The longest settings page a request names, in bytes of UTF-8. */
export const URL_MAX = 2048;

/** UTF-8 bytes of `s`. */
export const bytesOf = (s: string): number => new TextEncoder().encode(s).length;

/**
 * A text as a request may carry one: within `max` bytes of UTF-8, no NUL, and well formed, with
 * no lone surrogate. Every text a request carries is one.
 */
export const isText = (u: unknown, max: number, empty = false): u is string =>
  typeof u === "string" &&
  (empty || u !== "") &&
  !u.includes("\0") &&
  u.isWellFormed() &&
  bytesOf(u) <= max;

/**
 * A name a CLI is given as one argument's value, as a model or an effort: printable ASCII, no
 * whitespace, not starting with `-`, so it is never read as an option.
 */
const isToken = (u: unknown, max: number): u is string =>
  isText(u, max) && /^[\x21-\x7e]+$/.test(u) && !u.startsWith("-");

/** A settings page: an `https` URL, which a URL with no host is not, printable ASCII. */
const isPage = (u: unknown): u is string => {
  if (!isText(u, URL_MAX) || !/^[\x21-\x7e]+$/.test(u)) return false;
  try {
    const url = new URL(u);
    return url.protocol === "https:";
  } catch {
    return false;
  }
};

/** How a rebase brings the PR up to date with its trunk: the job spec's `update`. */
export type Update = "rebase" | "merge" | "either";

/**
 * What every request names: who asks, about which PR and head, what it goes onto, and how it
 * publishes. The trunk and the layer below are the queue's job request's (`trunk`, `trunkSha`,
 * and for a stack layer the layer below's branch and its head as it was), one source for the
 * JobBox's spec and the Publisher's.
 */
type Asked = {
  readonly requesterTag: string;
  readonly installationId: number;
  readonly repoId: number;
  readonly requesterId: string;
  readonly prNumber: number;
  readonly expectedHead: string;
  readonly agent: boolean;
  /** `createOnly`: a stack layer, whose refs the adapter moves together. */
  readonly publishMode: "move" | "createOnly";
  /** The branch the PR merges into. */
  readonly trunk: string;
  /**
   * The commit the job goes onto, the Rust's `onto`: the trunk's head, or for a stack layer the
   * rebased layer below's.
   */
  readonly trunkSha: string;
  /** A stack layer's: the layer below's branch, where its changes start. `null` for a PR or a stack's bottom. */
  readonly base: string | null;
  /** A stack layer's: the layer below's head as it was, from which the layer's own commits start. */
  readonly upstream: string | null;
  readonly update: Update;
  readonly settings: Settings;
};

/** A branch name as git's `check-ref-format --branch` takes it: the Publisher's spec checks the same. */
export { isBranch };

/** Where the requester makes a stack layer's restack refs: outside `refs/heads`, MergeLoop's own. */
export const RESTACK_PREFIX = "refs/mergeloop/restack/";
/** The highest PR number GitHub's API takes. */
const PR_MAX = 2 ** 31 - 1;

/**
 * A restack ref, `refs/mergeloop/restack/<hash>/<pr>`: `<hash>` 8 to 64 lowercase hex digits (a
 * short hash of the queue job's id), `<pr>` a PR's number in decimal, no leading zero. Nothing
 * else: a request cannot name any other ref as what it goes onto.
 */
export const isRestackRef = (u: unknown): u is string => {
  if (typeof u !== "string" || !u.startsWith(RESTACK_PREFIX)) return false;
  const m = /^([0-9a-f]{8,64})\/([1-9][0-9]{0,9})$/.exec(u.slice(RESTACK_PREFIX.length));
  return m !== null && Number(m[2]) <= PR_MAX;
};

/** A commit id: 40 or 64 lowercase hex digits, not all zeros. */
export const isCommit = (u: unknown): u is string =>
  typeof u === "string" && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(u) && !/^0+$/.test(u);

/**
 * Whether a request held by a record names what it goes onto: one stored before the request had
 * these fields does not, and its job cannot be specified.
 */
export const namesItsBase = (req: Request): boolean =>
  ["trunk", "trunkSha", "base", "upstream", "update"].every((k) => Object.hasOwn(req, k));

/**
 * Each task's own, as its job spec's task carries it on the wire, the Rust's `Task` names and all:
 * decoded by that task's schema (`@mergeloop/protocol`), exactly, so what is asked is what the job
 * is given. What GitHub shows, and a PR can shape, is bounded: a failed check's name and details,
 * an author's reply, a human's answer and question.
 */
/** A failed check, as GitHub shows it: what a fix is told. */
export type Failure = { readonly name: string; readonly details: string };
export type FixParams = { readonly failures: ReadonlyArray<Failure> };
export type ReviewParams = {
  /** What humans answered on earlier heads, each a `Review.Answered` as the spec encodes it. */
  readonly answered: ReadonlyArray<Json>;
  /** What the last review sent back, each a `Review.SentBack`. */
  readonly sent_back: ReadonlyArray<Json>;
  /** The approved head, when only the commits after it need reading. */
  readonly since: string | null;
  /** The head the last review's findings went back on. */
  readonly reviewed: string | null;
  readonly depth: "quick" | "standard" | "deep";
  readonly max_turns: number;
};
export type AnswerParams = {
  /** The finding asked about, a `Review.Finding` as the spec encodes it. */
  readonly finding: Json;
  readonly question: string;
  /** The finding went back to the author, and this is their reply. */
  readonly sent_back: boolean;
};

/**
 * What a request's parameters may hold, as one rule: every text within its bound in bytes of UTF-8,
 * with no NUL and no lone surrogate; every list within its bound, nested ones included. A field's
 * own bound where it has one; else a text's is `TEXT_MAX`, what the job's result reader holds every
 * string to, and a list's `LIST_MAX`, the longest a finding's code may be. The lists of a finding
 * are held to what that reader holds them to.
 */
export const TEXT_MAX = 16 * 1024;
/** The longest requester's tag and id, in bytes of UTF-8. */
export const TAG_MAX = 256;
export const LIST_MAX = 200;
/** The most failed checks a fix is told of, the longest name of one, and the most of its details. */
export const FAILURES_MAX = 32;
export const CHECK_NAME_MAX = 256;
export const DETAILS_MAX = 32 * 1024;
/** The most findings a review is told were answered, or went back, on earlier heads. */
export const EARLIER_MAX = 100;
/** The longest name a finding's answer is signed with. */
export const BY_MAX = 256;
/** The most places, related places, checks and evidence files a finding names, and votes it has. */
export const PLACES_MAX = 20;
export const VOTES_MAX = 9;

/** Each list's bound by its key, wherever it is. */
const LISTS: Readonly<Record<string, number>> = {
  failures: FAILURES_MAX,
  answered: EARLIER_MAX,
  sent_back: EARLIER_MAX,
  also_at: PLACES_MAX,
  related: PLACES_MAX,
  checked: PLACES_MAX,
  files: PLACES_MAX,
  votes: VOTES_MAX,
};
/** Each text's bound by its key, wherever it is. */
const TEXTS: Readonly<Record<string, number>> = {
  name: CHECK_NAME_MAX,
  details: DETAILS_MAX,
  by: BY_MAX,
};

/** Why `u`, under `key`, breaks the parameters' rule, if it does: the key it breaks it at. */
const heldTo = (u: unknown, key: string): string | undefined => {
  if (typeof u === "string") return isText(u, TEXTS[key] ?? TEXT_MAX, true) ? undefined : key;
  if (Array.isArray(u)) {
    if (u.length > (LISTS[key] ?? LIST_MAX)) return key;
    for (const x of u) {
      const bad = heldTo(x, key);
      if (bad !== undefined) return bad;
    }
    return undefined;
  }
  if (isObject(u))
    for (const [k, v] of Object.entries(u)) {
      const bad = heldTo(v, k);
      if (bad !== undefined) return bad;
    }
  return undefined;
};

const PARAMS: Readonly<Record<"fix" | "review" | "answer", ReadonlyArray<string>>> = {
  fix: ["failures"],
  review: ["answered", "sent_back", "since", "reviewed", "depth", "max_turns"],
  answer: ["finding", "question", "sent_back"],
};
const SPEC_TASK = { fix: "fix_checks", review: "review", answer: "question" } as const;
const decodeTask = Schema.decodeUnknownExit(SpecTask, { onExcessProperty: "error" });
const encodeTask = Schema.encodeUnknownSync(SpecTask);
/** A finding's `settled`, when it says one: the protocol's own, which it reads leniently. */
const SETTLED: ReadonlyArray<unknown> = [null, "fixed", "wrong", "intended"];

/** The findings among task `task`'s parameters. */
const findingsOf = (task: "review" | "answer", p: Record<string, unknown>) =>
  task === "answer"
    ? [p.finding]
    : [
        ...(p.answered as Array<{ finding: unknown }>),
        ...(p.sent_back as Array<{ finding: unknown }>),
      ].map((e) => e.finding);

/**
 * The most task parameters may take, in bytes of UTF-8, as the job's spec carries them: decoded and
 * encoded again, every default filled in.
 */
export const PARAMS_MAX_BYTES = 512 * 1024;

/** Why `p` is not task `task`'s parameters, if it is not. */
const paramsInvalid = (task: "fix" | "review" | "answer", p: unknown): string | undefined => {
  if (!isObject(p) || !exactly(p, PARAMS[task])) return "params";
  const bad = heldTo(p, "params");
  if (bad !== undefined) return `params.${bad}`;
  const decoded = decodeTask({ type: SPEC_TASK[task], ...p });
  if (Exit.isFailure(decoded)) return "params";
  if (bytesOf(JSON.stringify(encodeTask(decoded.value))) > PARAMS_MAX_BYTES) return "params.size";
  if (task === "review") {
    if (!(p.since === null || isCommit(p.since))) return "params.since";
    if (!(p.reviewed === null || isCommit(p.reviewed))) return "params.reviewed";
    if (!Number.isSafeInteger(p.max_turns)) return "params";
  }
  // Read leniently by the protocol, so held here: a value it would drop is not what was asked.
  if (task !== "fix")
    for (const f of findingsOf(task, p))
      if (isObject(f) && Object.hasOwn(f, "settled") && !SETTLED.includes(f.settled))
        return "params.settled";
  return undefined;
};

/**
 * A job asked for: one shape per task, a review's and an answer's with their parameters, and every
 * leaf a JSON value. What the record keeps, and what its digest covers, is exactly this.
 */
export type Request =
  | (Asked & {
      readonly task: "rebase";
      /**
       * A stack layer's: the ref at `trunkSha`, the layer below as rebased, which the requester
       * makes (`isRestackRef`) and the Publisher fetches what it goes onto by. Set exactly when
       * `base` is. `null` for a PR or a stack's bottom, whose onto is the trunk's branch.
       */
      readonly ontoRef: string | null;
      /**
       * A stack layer's: the layer below's branch (`base`) head as the requester read it, which the
       * Publisher pins that branch's ref at. `upstream`, where the layer's own commits start, is an
       * ancestor of it: the same commit, or the layer below's head before commits MergeLoop added
       * to it (a fix's). Set exactly when `base` is.
       */
      readonly baseSha: string | null;
    })
  | (Asked & { readonly task: "fix"; readonly params: FixParams })
  | (Asked & { readonly task: "review"; readonly params: ReviewParams })
  | (Asked & { readonly task: "answer"; readonly params: AnswerParams });

export type Task = Request["task"];

/**
 * The most a request's JSON text may hold, in bytes of UTF-8: what is stored, settings and a
 * review's earlier findings and all. With the PR's text, it keeps the record's row, and the
 * spec's, well within the object's row limit (`spec.ts`, `ROW_MAX`).
 */
export const REQUEST_MAX_BYTES = 384 * 1024;
/** The deepest a request's JSON may nest, its settings included. */
export const REQUEST_MAX_DEPTH = 32;

/** How deep JSON `text` nests, read in one pass: no recursion, whatever the text. */
const depthOf = (text: string): number => {
  let depth = 0;
  let most = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (quoted) {
      if (ch === 0x5c) i++;
      else if (ch === 0x22) quoted = false;
    } else if (ch === 0x22) quoted = true;
    else if (ch === 0x5b || ch === 0x7b) most = Math.max(most, ++depth);
    else if (ch === 0x5d || ch === 0x7d) depth--;
  }
  return most;
};

const isObject = (u: unknown): u is Record<string, unknown> =>
  typeof u === "object" && u !== null && !Array.isArray(u);
/** Exactly `keys`, every one of them present: no more, no fewer. */
const exactly = (u: Record<string, unknown>, keys: ReadonlyArray<string>) =>
  Object.keys(u).length === keys.length && keys.every((k) => Object.hasOwn(u, k));
const isInt = (u: unknown): u is number => Number.isSafeInteger(u);
/** One of GitHub's ids: a whole number from 1. */
const isId = (u: unknown): u is number => isInt(u) && u >= 1;

/**
 * Who a job is, as the request that starts it and the message that tells its result both carry
 * it: the requester's tag and its own id, each a text within `TAG_MAX`; the installation and the
 * repository, GitHub's ids. One check for both, so every job that can be started can be told.
 */
export const isWho = (
  u: Readonly<Record<string, unknown>>,
): u is Readonly<Record<string, unknown>> &
  Pick<Request, "requesterTag" | "installationId" | "repoId" | "requesterId"> =>
  isText(u.requesterTag, TAG_MAX) &&
  isText(u.requesterId, TAG_MAX) &&
  isId(u.installationId) &&
  isId(u.repoId);
const ASKED = [
  "requesterTag",
  "installationId",
  "repoId",
  "requesterId",
  "prNumber",
  "expectedHead",
  "agent",
  "publishMode",
  "trunk",
  "trunkSha",
  "base",
  "upstream",
  "update",
  "settings",
  "task",
] as const;

/**
 * `u` as a request, if it is one, exactly. It is written as JSON once, here; a value that cannot
 * be, as a cycle, a big integer or a getter that throws, is refused, as is a text past
 * `REQUEST_MAX_BYTES` or nesting past `REQUEST_MAX_DEPTH`. From then on the request is that text,
 * read back: what the code holds, stores and digests is what JSON says, never the caller's object.
 * It must have the fields of its task and no others, each of its type, every number a whole one
 * but the settings'. Else why not.
 */
export const decodeRequest = (
  u: unknown,
):
  | { readonly _tag: "Request"; readonly request: Request }
  | { readonly _tag: "Invalid"; readonly reason: string } => {
  const invalid = (reason: string) => ({ _tag: "Invalid", reason }) as const;
  let text: string | undefined;
  try {
    text = JSON.stringify(u);
  } catch {
    return invalid("not JSON");
  }
  if (text === undefined) return invalid("not JSON");
  if (bytesOf(text) > REQUEST_MAX_BYTES) return invalid("too large");
  if (depthOf(text) > REQUEST_MAX_DEPTH) return invalid("too deep");
  return shaped(JSON.parse(text) as unknown);
};

/** Why `u` is not a request's settings, if it is not: their field, named. */
const settingsInvalid = (u: unknown): string | undefined => {
  if (
    !isObject(u) ||
    !exactly(u, ["provider", "model", "effort", "verify", "settingsUrl", "onPlan"])
  )
    return "settings";
  if (u.provider !== "anthropic" && u.provider !== "openai" && u.provider !== "openrouter")
    return "settings.provider";
  if (!isToken(u.model, MODEL_MAX)) return "settings.model";
  if (!isToken(u.effort, EFFORT_MAX)) return "settings.effort";
  const v = u.verify;
  if (!Array.isArray(v) || v.length > VERIFY_MAX || !v.every((c) => isText(c, COMMAND_MAX)))
    return "settings.verify";
  const url = u.settingsUrl;
  if (url !== null && !isPage(url)) return "settings.settingsUrl";
  // A ChatGPT plan calls OpenAI's models through Codex's backend, and nothing else.
  if (typeof u.onPlan !== "boolean" || (u.onPlan && u.provider !== "openai"))
    return "settings.onPlan";
  return undefined;
};

/** A value read from JSON text, as a request, if it has its task's shape exactly. */
const shaped = (
  u: unknown,
):
  | { readonly _tag: "Request"; readonly request: Request }
  | { readonly _tag: "Invalid"; readonly reason: string } => {
  const invalid = (reason: string) => ({ _tag: "Invalid", reason }) as const;
  if (!isObject(u)) return invalid("not an object");
  const task = u.task;
  if (task !== "rebase" && task !== "fix" && task !== "review" && task !== "answer")
    return invalid("task");
  const withParams = task !== "rebase";
  if (!exactly(u, withParams ? [...ASKED, "params"] : [...ASKED, "ontoRef", "baseSha"]))
    return invalid("fields");
  if (!isText(u.requesterTag, TAG_MAX) || !isText(u.requesterId, TAG_MAX))
    return invalid("a text field");
  if (!isWho(u)) return invalid("who asked");
  if (!isCommit(u.expectedHead)) return invalid("expectedHead");
  if (!isInt(u.prNumber)) return invalid("a number field");
  if (typeof u.agent !== "boolean") return invalid("agent");
  if (u.publishMode !== "move" && u.publishMode !== "createOnly") return invalid("publishMode");
  if (!isBranch(u.trunk)) return invalid("trunk");
  if (!isCommit(u.trunkSha)) return invalid("trunkSha");
  if (u.base !== null && !isBranch(u.base)) return invalid("base");
  // What a stack layer's job names of the layer below, per task, as the Rust's requesters set it:
  // a rebase or a fix replays the layer's own commits, so names the layer below's branch and its
  // head as it was, or neither (`queue.rs:4381-4384`, `4772-4779`); a review or an answer names
  // only the branch, its changes read against it, and no head (`review.rs:540-543`, `1325-1328`).
  if (task === "rebase" || task === "fix") {
    if (u.base === null ? u.upstream !== null : !isCommit(u.upstream)) return invalid("upstream");
  } else if (u.upstream !== null) return invalid("upstream");
  // A rebased layer goes onto the layer below as rebased, by the restack ref at it.
  if (task === "rebase" && (u.base === null ? u.ontoRef !== null : !isRestackRef(u.ontoRef)))
    return invalid("ontoRef");
  if (task === "rebase" && (u.base === null ? u.baseSha !== null : !isCommit(u.baseSha)))
    return invalid("baseSha");
  if (u.update !== "rebase" && u.update !== "merge" && u.update !== "either")
    return invalid("update");
  const settings = settingsInvalid(u.settings);
  if (settings !== undefined) return invalid(settings);
  if (task !== "rebase") {
    const params = paramsInvalid(task, u.params);
    if (params !== undefined) return invalid(params);
  }
  return { _tag: "Request", request: u as unknown as Request };
};

/** What GitHub says of the PR. */
export interface Pr {
  readonly number: number;
  readonly baseRepoId: number;
  readonly baseFullName: string;
  readonly headSha: string;
  /** `null` when the fork is gone. */
  readonly headRepoId: number | null;
  readonly headFullName: string | null;
  readonly headRef: string;
  readonly maintainerCanModify: boolean;
  /** The PR's title and body, as its author wrote them: a job's prompt says them. */
  readonly title: string;
  readonly body: string;
}

/**
 * The longest PR title and body a job's spec carries, in bytes of UTF-8: a title of GitHub's 256
 * characters at their widest, and a body of 64 KiB. A PR's author writes them, so GitHub's record
 * is cut to them.
 */
export const TITLE_MAX = 1024;
export const BODY_MAX = 65_536;

/**
 * `s` as a text a job's spec may carry: well formed, a lone surrogate replaced; each NUL as
 * U+FFFD; and within `max` bytes of UTF-8, cut where a character ends.
 */
export const cut = (s: string, max: number): string => {
  const text = s.toWellFormed().replaceAll("\0", "\uFFFD");
  if (bytesOf(text) <= max) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = bytesOf(ch);
    if (bytes + n > max) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
};

export interface Derived {
  readonly repo: string;
  readonly cloneUrl: string;
  readonly headRef: string;
  readonly fork: boolean;
  readonly agent: boolean;
  readonly head: {
    readonly repoId: number | null;
    readonly fullName: string | null;
    readonly ref: string;
    readonly maintainerCanModify: boolean;
  };
  /** The PR's title and body, cut to `TITLE_MAX` and `BODY_MAX` bytes. */
  readonly title: string;
  readonly body: string;
}

/**
 * The runner's key: who asked, the installation, the repo and the requester's own id, each
 * length-prefixed, hashed. Two workspaces' jobs never share a runner.
 */
export const keyOf = (
  who: Pick<Request, "requesterTag" | "installationId" | "repoId" | "requesterId">,
) =>
  Effect.promise(async () => {
    const parts = [
      who.requesterTag,
      String(who.installationId),
      String(who.repoId),
      who.requesterId,
    ];
    const bytes = parts.flatMap((p) => {
      const b = [...new TextEncoder().encode(p)];
      return [
        (b.length >>> 24) & 255,
        (b.length >>> 16) & 255,
        (b.length >>> 8) & 255,
        b.length & 255,
        ...b,
      ];
    });
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  });

/** The job from what GitHub says of the PR: what is fetched, and whether an agent runs. */
export const derive = (
  req: Request,
  pr: Pr,
):
  | { readonly _tag: "Job"; readonly job: Derived }
  | { readonly _tag: "Refused"; readonly reason: string } => {
  // A record stored before a request named what it goes onto: no spec could be written for it.
  if (!namesItsBase(req))
    return { _tag: "Refused", reason: "no base: asked before requests named one" };
  if (pr.number !== req.prNumber) return { _tag: "Refused", reason: "number" };
  if (pr.baseRepoId !== req.repoId) return { _tag: "Refused", reason: "repo" };
  // A head branch named as git takes no branch, as one outside printable ASCII: no job could fetch
  // or push it. Refused for good, by name: asked again, it is refused again.
  if (!isBranch(pr.headRef)) return { _tag: "Refused", reason: "head branch" };
  // An answer is about the head that was reviewed: the PR may have moved on since, and that head
  // is fetched as it was.
  if (req.task !== "answer" && pr.headSha !== req.expectedHead)
    return { _tag: "Refused", reason: "head moved" };
  const fork = pr.headRepoId === null || pr.headRepoId !== pr.baseRepoId;
  // Only a rebase runs without an agent; a fork's PR gets none.
  if (fork && req.task !== "rebase") return { _tag: "Refused", reason: "fork" };
  // A rebase is pushed to the fork's branch: with the fork gone, nothing could take it.
  if (pr.headRepoId === null) return { _tag: "Refused", reason: "fork gone" };
  const job: Derived = {
    repo: pr.baseFullName,
    cloneUrl: `https://github.com/${pr.baseFullName}.git`,
    headRef: fork ? `refs/pull/${req.prNumber}/head` : `refs/heads/${pr.headRef}`,
    fork,
    agent: !fork && req.agent,
    head: {
      repoId: pr.headRepoId,
      fullName: pr.headFullName,
      ref: pr.headRef,
      maintainerCanModify: pr.maintainerCanModify,
    },
    title: cut(pr.title, TITLE_MAX),
    body: cut(pr.body, BODY_MAX),
  };
  return { _tag: "Job", job };
};
