// What a queued PR needs next from the agent that queued it, decided: `need`, `off`, `need_id`,
// `began` and the decision half of `view` in `crates/web/src/need.rs`. Pure, from where the queue
// has the PR, how it last left the queue, its newest events, when it last joined the queue and its
// head now. The brief's text (`needBrief.ts`) and the route (`need.ts`) build on it.
//
// A need's id is the Rust's, byte for byte: the SHA-256 of the same key, its parts as Rust's
// `Debug` writes them (`debugString`), so an agent that saw a need from either gets the same id.
// Unlike the Rust, on purpose: `debugString` escapes ASCII and C1 controls alone, so a key with
// other non-printing code points (combining marks, variation selectors, ZWJ, NBSP) gets another id
// than the Rust's: at the switch, a need the agent had handled is answered once more.
import type { V1 } from "@mergeloop/api";
import type { NeedViews } from "@mergeloop/api/routes";
import { hash } from "@mergeloop/auth";
import { RepoConfig } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

type NeedKind = NeedViews.NeedKind;

/** How the PR last left the queue, as the decision reads it. */
export interface NeedExit {
  readonly id: number;
  readonly outcome: string;
  readonly detail: string;
  /** The head the queue judged, for an ejection. */
  readonly head: Option.Option<string>;
  readonly at: string;
}

/** One of the PR's queue events, newest first in a list. */
export interface NeedEvent {
  readonly at: string;
  readonly kind: string;
  readonly message: string;
}

/** A need: what it is, the stack's layer it is on, and what the queue says of it. */
export interface Need {
  readonly kind: NeedKind;
  readonly layer: number | null;
  /** The hold, or how it left. */
  readonly detail: string;
  /** A review whose post was given up: its retry posts it, and runs nothing. */
  readonly unposted?: true;
}

/**
 * The `mergeloop` CLI's exit code for a need: 0 for work to do, a failed review to retry
 * included, 10 merged, 11 ejected, 12 waiting on a human. A repo whose queue does not run waits on
 * one too: only a human sets it up. 2 is the CLI's own, for an error.
 */
export const exitCode = (kind: NeedKind): number => {
  switch (kind) {
    case "queue":
    case "wait":
    case "threads":
    case "changes":
    case "draft":
    case "review_failed":
      return 0;
    case "merged":
      return 10;
    case "ejected":
      return 11;
    case "human":
    case "removed":
    case "off":
      return 12;
  }
};

/** Why a repo's queue does not run, and the one thing that runs it. */
export const off = (repo: V1.RepoStatusView): string => {
  // Only a queue that would run is paused by its config: an off repo's error can be stale. The
  // error starts with the file's path, which may be the legacy one.
  if (repo.state === "paused" && repo.config_error !== null) {
    return `its config file does not parse: ${repo.config_error}. A PR that fixes that file, merged outside the queue, runs it`;
  }
  if (!repo.installed) {
    return "MergeLoop's GitHub App is not installed on it. A human installs the App on the repo, from the MergeLoop dashboard";
  }
  if (repo.override === "off") {
    return "the MergeLoop dashboard turned it off. A human turns it on there";
  }
  return `its default branch has no \`${RepoConfig.REPO_CONFIG_PATH}\`. A PR that adds one, merged outside the queue, turns it on, or a human turns it on in the MergeLoop dashboard`;
};

/** `need`: what the PR needs, from where the queue has it and how it last left. */
export const needOf = (status: V1.PullStateView, exit: Option.Option<NeedExit>): Need => {
  const of = (kind: NeedKind, detail: string): Need => ({ kind, layer: null, detail });
  if (status.mergeloop.state !== "on") return of("off", off(status.mergeloop));
  const queue = status.queue;
  if (queue === null) {
    if (Option.isNone(exit)) return of("queue", "it is not queued");
    const e = exit.value;
    if (e.outcome === "merged") return of("merged", e.detail);
    if (e.outcome === "merged-outside") return of("merged", "");
    if (e.outcome === "ejected") return of("ejected", e.detail);
    return of("removed", e.outcome);
  }
  if (queue.state === "running") return of("wait", "the queue is running it");
  if (queue.state !== "held" || queue.hold === null) {
    return of("wait", `it is number ${queue.position} in line`);
  }
  const hold = queue.hold;
  return {
    kind: kindOfHold(hold.reason),
    layer: hold.layer,
    detail: hold.message,
    ...(hold.reason === "review_unposted" ? { unposted: true as const } : {}),
  };
};

const kindOfHold = (reason: V1.HoldReasonView): NeedKind => {
  switch (reason) {
    case "review_changes":
    case "unresolved_threads":
      return "threads";
    case "changes_requested":
      return "changes";
    case "draft":
      return "draft";
    case "review_failed":
    case "review_unposted":
      return "review_failed";
    case "review_asks":
    case "review_retargeted":
    case "review_required":
    case "workflow_approval":
    case "fork_edits_off":
    case "no_queue":
    case "no_subscription":
    case "agent_unavailable":
      return "human";
    // Each lifts by itself.
    case "fair_use_limit":
    case "other_queue":
    case "prep_rebasing":
    case "prep_checks":
    case "prep_fixing":
    case "reviewing":
      return "wait";
  }
};

/** How the agent's review ends, as the review logs it. */
const REVIEW_ENDS = ["review-sent-back", "review-asks", "review-failed"];

/** The holds of a review that are its post's to show: each waits while the post is owed. */
const POSTED: ReadonlyArray<V1.HoldReasonView> = [
  "review_changes",
  "review_asks",
  "review_failed",
  "review_unposted",
];

/** How a review's post ends where it does not go out, as the review logs it. */
const POST_ENDS = ["review-post-given-up", "review-post-dropped"];

/**
 * What begins the wait for a review's post, as the review logs it: its end, which owes the post,
 * or the post's last end unposted, after which only a retry or the gate owes it again.
 */
const OWES = [...REVIEW_ENDS, ...POST_ENDS];

/** The holds of a review whose threads take questions for its agent. */
const ASKING: ReadonlyArray<V1.HoldReasonView> = ["review_changes", "review_asks"];

/** What a PR waits on while its review's agent answers a question in its threads. */
export const ANSWERING = "MergeLoop's agent is answering a question in its review's threads";

/**
 * A hold of a review whose threads take questions begins anew where its agent answered one: the
 * answer's reply settled.
 */
const ANSWERED = "review-answered";

/**
 * The newest of `events`, newest first, that began `hold`. A hold the agent's review ended in
 * shows as the review ends, before the queue logs it held: its review's end began it, whichever
 * way it ended. Any other hold began as the queue logged it held.
 */
export const began = (
  hold: V1.HoldView,
  events: ReadonlyArray<NeedEvent>,
): Option.Option<NeedEvent> => {
  const ofReview =
    hold.reason === "review_changes" ||
    hold.reason === "review_asks" ||
    hold.reason === "review_failed";
  // A post given up began as its post was given up, or dropped before: each new one is a new need.
  const ends =
    hold.reason === "review_unposted"
      ? POST_ENDS
      : ASKING.includes(hold.reason)
        ? [...REVIEW_ENDS, ANSWERED]
        : ofReview
          ? REVIEW_ENDS
          : undefined;
  return Option.fromNullishOr(
    events.find((e) =>
      ends !== undefined ? ends.includes(e.kind) : e.kind === "held" && e.message === hold.message,
    ),
  );
};

/** Rust's `Debug` of a `&str`: quoted, its quotes, backslashes and control characters escaped. */
export const debugString = (s: string): string => {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (c === 0) out += "\\0";
    else if (c < 0x20 || (c >= 0x7f && c < 0xa0)) out += `\\u{${c.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
};

/** Rust's `Debug` of `NeedKind`: the variant's name. */
const debugKind = (kind: NeedKind): string =>
  kind
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");

const debugOption = <A>(o: Option.Option<A>, show: (a: A) => string): string =>
  Option.match(o, { onNone: () => "None", onSome: (a) => `Some(${show(a)})` });

/**
 * `need_id`: the need as it is now. A new hold, or a new start of the same hold, makes it a new
 * one; other events are none.
 */
export const needId = (
  need: Need,
  exit: Option.Option<NeedExit>,
  begun: Option.Option<NeedEvent>,
): Effect.Effect<string> => {
  const beganKey = Option.map(begun, (e) => `${e.at}|${e.kind}|${e.message}`);
  const key = [
    debugKind(need.kind),
    debugOption(Option.fromNullishOr(need.layer), String),
    need.detail,
    debugOption(
      Option.map(exit, (e) => e.id),
      String,
    ),
    debugOption(beganKey, debugString),
  ].join("|");
  return Effect.map(hash(key), (h) => h.slice(0, 16));
};

/**
 * A need decided: what it is, its id, and the command the agent runs once it is done (the view's
 * `then`).
 */
export interface Decided {
  readonly need: Need;
  readonly id: string;
  readonly command: string;
}

/**
 * The decision half of the Rust's `view`. `enqueued` is when the PR last joined the queue, `head`
 * its head now (read only to judge an ejection), `after` the need the agent saw last.
 */
export const decide = (
  status: V1.PullStateView,
  exit: Option.Option<NeedExit>,
  events: ReadonlyArray<NeedEvent>,
  enqueued: Option.Option<string>,
  head: Option.Option<string>,
  after: Option.Option<string>,
  /** The PRs whose newest review's post is owed, not yet on GitHub. */
  posting: ReadonlyArray<number> = [],
  /** The PRs whose newest review has a question unanswered, or a reply its answer owes. */
  answering: ReadonlyArray<number> = [],
): Effect.Effect<Decided> =>
  Effect.gen(function* () {
    // The queue logs `enqueued` as it takes the PR back, before its lane is saved: an exit older
    // than that is how it left before, not where it is now.
    const joining =
      status.queue === null &&
      Option.isSome(exit) &&
      Option.isSome(enqueued) &&
      enqueued.value > exit.value.at;
    // An ejection judged the head it names: one of an older head says nothing of the PR now.
    const judged = Option.flatMap(exit, (e) => e.head);
    const stale = Option.isSome(judged) && Option.isSome(head) && judged.value !== head.value;
    const kept = Option.filter(exit, () => status.queue === null && !joining && !stale);
    const hold = status.queue?.hold ?? null;
    // Held by a review whose post is still on its way: what it asks is not on GitHub yet.
    const owed =
      hold !== null &&
      POSTED.includes(hold.reason) &&
      posting.includes(hold.layer ?? status.number);
    // Held by a review its agent is still answering a question of, in one of its threads.
    const asked =
      hold !== null &&
      ASKING.includes(hold.reason) &&
      answering.includes(hold.layer ?? status.number);
    let need: Need = joining
      ? { kind: "wait", layer: null, detail: "it is joining the queue" }
      : owed
        ? { kind: "wait", layer: hold.layer, detail: "MergeLoop is posting its review on GitHub" }
        : asked
          ? { kind: "wait", layer: hold.layer, detail: ANSWERING }
          : needOf(status, kept);
    // The wait for a post began as the post was owed, whichever hold shows it meanwhile.
    const begun = owed
      ? Option.fromNullishOr(events.find((e) => OWES.includes(e.kind)))
      : hold === null
        ? Option.none()
        : began(hold, events);
    let id = yield* needId(need, kept, begun);
    // The agent saw it ejected, and runs `then`: it queues it again, and waits on that until the
    // queue takes it. Not one someone took out: only they, or the user, queue it again.
    const requeue = `${id}-q`;
    if (need.kind === "ejected" && Option.exists(after, (a) => a === id || a === requeue)) {
      need = { kind: "queue", layer: null, detail: need.detail };
      id = requeue;
    }
    return { need, id, command: `mergeloop ${status.repo}#${status.number} --after ${id}` };
  });
