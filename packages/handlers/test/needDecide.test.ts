// What a queued PR needs next, decided: the Rust's unit tests of `crates/web/src/need.rs`, by name,
// as far as they decide (the brief's text is `needBrief.test.ts`'s).
import { describe, expect, it } from "@effect/vitest";
import type { V1 } from "@mergeloop/api";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  ANSWERING,
  type Decided,
  debugString,
  decide,
  exitCode,
  type NeedEvent,
  type NeedExit,
  needId,
  needOf,
  off,
} from "../src/needDecide.ts";

const repoStatus: V1.RepoStatusView = {
  state: "on",
  installed: true,
  has_config: true,
  override: null,
  config_error: null,
  hold: null,
  missing_key: null,
};

const status = (queue: V1.QueueView | null): V1.PullStateView => ({
  repo: "o/r",
  number: 6,
  url: "",
  mergeloop: repoStatus,
  queue,
  merged: null,
  ejected: null,
});

const held = (reason: V1.HoldReasonView, layer: number | null = null): V1.QueueView => ({
  trunk: "main",
  state: "held",
  stage: null,
  hold: { reason, layer, message: "the hold" },
  priority: false,
  position: 2,
  stack: null,
  batch_pr: null,
});

const exit = (id: number, outcome: string, o: Partial<NeedExit> = {}): NeedExit => ({
  id,
  outcome,
  detail: "checks failed",
  head: Option.none(),
  at: "2026-11-04T10:00:00.000Z",
  ...o,
});

const event = (kind: string, o: Partial<NeedEvent> = {}): NeedEvent => ({
  at: "2026-11-04T10:00:00.000Z",
  kind,
  message: "",
  ...o,
});

const logged = (at: string, kind: string, message: string): NeedEvent => ({
  at: `2026-11-04T10:${at}.000Z`,
  kind,
  message,
});

/** The Rust tests' `view`: the newest event, `enqueued` if it is the queue taking the PR back. */
const view = (
  s: V1.PullStateView,
  e: NeedExit | null,
  newest: NeedEvent | null,
  after: string | null,
): Effect.Effect<Decided> =>
  decide(
    s,
    Option.fromNullishOr(e),
    newest === null ? [] : [newest],
    Option.fromNullishOr(newest?.kind === "enqueued" ? newest.at : null),
    Option.none(),
    Option.fromNullishOr(after),
  );

const full = (
  s: V1.PullStateView,
  e: NeedExit | null,
  events: ReadonlyArray<NeedEvent>,
  enqueued: string | null,
  head: string | null,
  after: string | null,
) =>
  decide(
    s,
    Option.fromNullishOr(e),
    events,
    Option.fromNullishOr(enqueued),
    Option.fromNullishOr(head),
    Option.fromNullishOr(after),
  );

describe("crates/web/src/need.rs", () => {
  it("a_hold_is_the_authors_or_a_humans_or_lifts_by_itself", () => {
    const kind = (reason: V1.HoldReasonView) => needOf(status(held(reason)), Option.none()).kind;
    expect(kind("review_changes")).toBe("threads");
    expect(kind("unresolved_threads")).toBe("threads");
    expect(kind("changes_requested")).toBe("changes");
    expect(kind("draft")).toBe("draft");
    expect(kind("review_asks")).toBe("human");
    expect(kind("review_failed")).toBe("review_failed");
    expect(kind("review_required")).toBe("human");
    expect(kind("reviewing")).toBe("wait");
    expect(kind("prep_fixing")).toBe("wait");
    expect(kind("agent_unavailable")).toBe("human");
    expect(kind("other_queue")).toBe("wait");
  });

  it("a_pr_out_of_the_queue_needs_what_its_exit_says", () => {
    const kind = (e: NeedExit | null) => needOf(status(null), Option.fromNullishOr(e)).kind;
    expect(kind(null)).toBe("queue");
    expect(kind(exit(1, "merged"))).toBe("merged");
    expect(kind(exit(1, "ejected"))).toBe("ejected");
    expect(kind(exit(1, "dequeued"))).toBe("removed");
  });

  it.effect("a_repo_whose_queue_does_not_run_needs_a_human_and_says_why", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [V1.RepoStatusView, string]> = [
        [{ ...repoStatus, installed: false }, "GitHub App is not installed"],
        [{ ...repoStatus, override: "off" }, "dashboard turned it off"],
        [{ ...repoStatus, has_config: false }, "has no `.mergeloop/mergeloop.yml`"],
        [{ ...repoStatus, config_error: "bad yaml" }, "does not parse: bad yaml"],
        // The file that did not parse was deleted: the error is stale.
        [
          { ...repoStatus, has_config: false, config_error: "bad yaml" },
          "has no `.mergeloop/mergeloop.yml`",
        ],
      ];
      for (const [repo, said] of cases) {
        const state: V1.RepoStateView =
          repo.config_error !== null && repo.has_config ? "paused" : "off";
        const v = yield* view({ ...status(null), mergeloop: { ...repo, state } }, null, null, null);
        expect([v.need.kind, exitCode(v.need.kind)]).toEqual(["off", 12]);
        expect(v.need.detail).toContain(said);
      }
    }),
  );

  it("a_config_error_names_the_file_that_does_not_parse", () => {
    const said = off({
      ...repoStatus,
      state: "paused",
      config_error: ".mergepatrol/mergepatrol.yml: bad yaml",
    });
    expect(said).toContain(".mergepatrol/mergepatrol.yml: bad yaml");
    expect(said).not.toContain(".mergeloop/mergeloop.yml");
  });

  it.effect("a_need_is_new_only_when_the_event_that_began_it_is", () =>
    Effect.gen(function* () {
      const threads = (message: string) => {
        const q = held("review_changes");
        return status({ ...q, hold: q.hold === null ? null : { ...q.hold, message } });
      };
      const sentBack = logged("00:00", "review-sent-back", "sent 1 of 4 things back");
      const first = yield* full(threads("sent back"), null, [sentBack], null, null, null);
      expect(first.command).toBe(`mergeloop o/r#6 --after ${first.id}`);
      expect(exitCode(first.need.kind)).toBe(0);
      // What the queue logs after it is no new need: its hold, a push, and the next hold, logged
      // before the lane that holds it is saved.
      const later = [
        logged("01:00", "held", "the agent is resolving its conflict"),
        logged("00:30", "head-moved", "the PR branch was pushed to"),
        logged("00:17", "held", "sent back"),
        sentBack,
      ];
      const seen = yield* full(threads("sent back"), null, later, null, null, first.id);
      expect(seen.id).toBe(first.id);
      // A review that sends changes back again is.
      const again = [logged("02:00", "review-sent-back", "sent 1 of 2 things back"), sentBack];
      const anew = yield* full(threads("sent back"), null, again, null, null, first.id);
      expect(anew.id).not.toBe(first.id);
    }),
  );

  it.effect("a_human_who_sends_back_a_review_that_asked_them_makes_a_new_need", () =>
    Effect.gen(function* () {
      const sentBack = [logged("00:00", "review-sent-back", "sent 1 of 1 things back")];
      const first = yield* full(status(held("review_changes")), null, sentBack, null, null, null);
      // The next review asks a human, who asks for changes: no review sends it back.
      const asked = [
        logged("01:00", "review-asks", "asks a human about 1 of 1 things"),
        ...sentBack,
      ];
      const answered = yield* full(
        status(held("review_changes")),
        null,
        asked,
        null,
        null,
        first.id,
      );
      expect(answered.need.kind).toBe("threads");
      expect(answered.id).not.toBe(first.id);
    }),
  );

  it.effect("a_held_need_begins_at_its_own_hold", () =>
    Effect.gen(function* () {
      const threads = () => status(held("unresolved_threads"));
      const atHold = [logged("00:00", "held", "the hold")];
      const first = yield* full(threads(), null, atHold, null, null, null);
      const later = [logged("00:30", "head-moved", ""), ...atHold];
      expect((yield* full(threads(), null, later, null, null, null)).id).toBe(first.id);
      const heldAgain = [logged("01:00", "held", "the hold"), ...atHold];
      expect((yield* full(threads(), null, heldAgain, null, null, null)).id).not.toBe(first.id);
    }),
  );

  it.effect("a_hold_transition_does_not_replay_the_old_threads_need", () =>
    Effect.gen(function* () {
      const first = yield* view(
        status(held("unresolved_threads")),
        null,
        event("review-sent-back"),
        null,
      );
      const current = yield* view(
        status(held("review_required")),
        null,
        event("review-sent-back"),
        first.id,
      );
      expect(current.need.kind).toBe("human");
      expect(current.id).not.toBe(first.id);
    }),
  );

  it.effect("an_ejection_the_agent_saw_is_queued_again", () =>
    Effect.gen(function* () {
      const ejected = yield* view(status(null), exit(4, "ejected"), null, null);
      expect([ejected.need.kind, exitCode(ejected.need.kind)]).toEqual(["ejected", 11]);
      const again = yield* view(status(null), exit(4, "ejected"), null, ejected.id);
      expect(again.need.kind).toBe("queue");
      expect(again.id).not.toBe(ejected.id);
      // Queued, and not in a lane yet: still that need, which the agent saw.
      const queued = yield* view(status(null), exit(4, "ejected"), null, again.id);
      expect([queued.need.kind, queued.id]).toEqual(["queue", again.id]);
    }),
  );

  it.effect("an_ejection_of_an_older_head_is_not_the_prs_need", () =>
    Effect.gen(function* () {
      const ejected = exit(4, "ejected", { head: Option.some("h1") });
      const need = (head: string) =>
        Effect.map(full(status(null), ejected, [], null, head, null), (v) => v.need.kind);
      expect(yield* need("h1")).toBe("ejected");
      // The agent pushed its fix after the queue judged h1: it queues the PR again.
      expect(yield* need("h2")).toBe("queue");
    }),
  );

  it.effect("a_pr_merged_outside_the_queue_briefs_merged", () =>
    Effect.gen(function* () {
      const merged = yield* view(
        status(null),
        exit(8, "merged-outside", { detail: "abc" }),
        null,
        null,
      );
      expect([merged.need.kind, exitCode(merged.need.kind)]).toEqual(["merged", 10]);
    }),
  );

  it.effect("a_pr_queued_again_after_its_exit_waits_while_it_joins_the_queue", () =>
    Effect.gen(function* () {
      const removed = yield* view(status(null), exit(8, "dequeued"), null, null);
      // The queue took it back and logged so, and its lane is not saved yet.
      const enqueued = event("enqueued", { at: "2026-11-04T10:05:00.000Z" });
      const joining = yield* view(status(null), exit(8, "dequeued"), enqueued, removed.id);
      expect([joining.need.kind, joining.need.detail]).toEqual(["wait", "it is joining the queue"]);
    }),
  );

  it.effect("a_requeued_pr_waits_through_its_initial_hold_before_the_lane_is_saved", () =>
    Effect.gen(function* () {
      const previous = exit(8, "ejected");
      const removed = yield* view(status(null), previous, null, null);
      // `held` is logged right after `enqueued`, so it is the newest event.
      const heldEvent = event("held", { at: "2026-11-04T10:05:01.000Z" });
      const joining = yield* full(
        status(null),
        previous,
        [heldEvent],
        "2026-11-04T10:05:00.000Z",
        null,
        removed.id,
      );
      expect(joining.need.kind).toBe("wait");
    }),
  );

  it.effect("an_event_after_the_exit_that_is_not_a_requeue_keeps_the_exit", () =>
    Effect.gen(function* () {
      const removed = yield* view(status(null), exit(8, "dequeued"), null, null);
      const done = event("review-done", { at: "2026-11-04T10:05:00.000Z" });
      const after = yield* view(status(null), exit(8, "dequeued"), done, null);
      expect(after.need.kind).toBe(removed.need.kind);
      expect(after.need.kind).not.toBe("wait");
    }),
  );

  it.effect("acknowledging_removal_does_not_authorize_requeue", () =>
    Effect.gen(function* () {
      const removed = yield* view(status(null), exit(8, "dequeued"), null, null);
      expect([removed.need.kind, exitCode(removed.need.kind)]).toEqual(["removed", 12]);
      // `after` acknowledges a need: the agent has not received permission to reverse the
      // user's removal.
      const acknowledged = yield* view(status(null), exit(8, "dequeued"), null, removed.id);
      expect(acknowledged.need.kind).not.toBe("queue");
    }),
  );

  it.effect("a_layers_need_points_at_the_layer", () =>
    Effect.gen(function* () {
      const v = yield* view(status(held("unresolved_threads", 4)), null, null, null);
      expect(v.need.layer).toBe(4);
    }),
  );
});

describe("a PR in the queue and not held", () => {
  it("waits: the queue runs it, or it is in line", () => {
    const q = held("reviewing");
    const of = (state: V1.QueueStateView) =>
      needOf(status({ ...q, state, hold: null }), Option.none());
    expect(of("running")).toEqual({ kind: "wait", layer: null, detail: "the queue is running it" });
    expect(of("waiting")).toEqual({ kind: "wait", layer: null, detail: "it is number 2 in line" });
  });
});

describe("a need's id, as the Rust's", () => {
  it.effect(
    "is the first 16 hex of the SHA-256 of the Rust's key, its parts as `Debug` writes them",
    () =>
      Effect.gen(function* () {
        // Each from Python's `hashlib.sha256` of the key the Rust's `format!` builds.
        expect(
          yield* needId(
            { kind: "queue", layer: null, detail: "it is not queued" },
            Option.none(),
            Option.none(),
          ),
        ).toBe("6e9b4e0da2df1ab2");
        expect(
          yield* needId(
            { kind: "threads", layer: 4, detail: "the hold" },
            Option.none(),
            Option.some(logged("00:00", "held", 'say "hi"')),
          ),
        ).toBe("3087f76e2a25041d");
        expect(
          yield* needId(
            { kind: "ejected", layer: null, detail: "checks failed" },
            Option.some(exit(4, "ejected")),
            Option.none(),
          ),
        ).toBe("54e0be4ad76732f1");
      }),
  );

  it("writes a string as Rust's `Debug` does", () => {
    expect(debugString('a "b" \\ c\nd\te\r\0\u0001')).toBe(
      '"a \\"b\\" \\\\ c\\nd\\te\\r\\0\\u{1}"',
    );
    expect(debugString("it's é")).toBe('"it\'s é"');
  });
});

describe("a need's id with characters Rust's `Debug` escapes and this service does not", () => {
  // Differs from the Rust on purpose: Rust's `Debug` of a string also escapes combining marks,
  // variation selectors, the zero-width joiner, a no-break space and other non-printing code
  // points, by its Unicode tables. This service escapes ASCII's and C1's controls alone, so a key
  // with such a character gets another id than the Rust gave. The id is this service's own: the
  // same need, the same id; another need, another id.
  const held = (message: string) =>
    needId(
      { kind: "threads", layer: null, detail: message },
      Option.none(),
      Option.some(logged("00:00", "held", message)),
    );

  it.effect(
    "is this service's, the same each time, for a variation selector and a decomposed accent",
    () =>
      Effect.gen(function* () {
        // `✔️` is U+2714 then the variation selector U+FE0F; `café` an `e` then U+0301.
        const check = "checks failed: lint \u2714\uFE0F";
        const accent = "branch cafe\u0301 moved";
        // Each from Python's `hashlib.sha256` of the key with the characters as they are.
        expect([yield* held(check), yield* held(check)]).toEqual([
          "b1493efa940d98ad",
          "b1493efa940d98ad",
        ]);
        expect(yield* held(accent)).toBe("154eee3115709227");
      }),
  );

  it("never renders two keys alike: the escaping is injective", () => {
    // A raw character and its escaped spelling cannot meet: a backslash is always escaped.
    const alphabet = [
      '"',
      "\\",
      "\n",
      "\r",
      "\t",
      "\0",
      "\u0001",
      "\u009f",
      "u",
      "{",
      "}",
      "1",
      "0",
      "n",
      "a",
      "é",
      "\u0301",
      "\uFE0F",
    ];
    const seen = new Map<string, string>();
    let seed = 7;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed;
    };
    for (let k = 0; k < 20_000; k++) {
      const s = Array.from({ length: next() % 6 }, () => alphabet[next() % alphabet.length]).join(
        "",
      );
      const out = debugString(s);
      const before = seen.get(out);
      expect(before === undefined || before === s).toBe(true);
      seen.set(out, s);
    }
    expect(debugString("\\u{1}")).not.toBe(debugString("\u0001"));
  });
});

describe("a review whose post was given up", () => {
  const unposted = (layer: number | null = null) => status(held("review_unposted", layer));

  it("needs its author's retry, a need of its own: the retry's kind, saying its post was given up", () => {
    const need = needOf(unposted(), Option.none());
    expect(need).toEqual({
      kind: "review_failed",
      layer: null,
      detail: "the hold",
      unposted: true,
    });
    expect(exitCode(need.kind)).toBe(0);
    expect(needOf(status(held("review_failed")), Option.none()).unposted).toBeUndefined();
  });

  it.effect(
    "is new as each post is given up or dropped, not as the queue logs its hold or the post is retried",
    () =>
      Effect.gen(function* () {
        const gaveUp = logged("00:00", "review-post-given-up", "its post was given up");
        const first = yield* full(unposted(), null, [gaveUp], null, null, null);
        // The tick logs the hold, and its author retries the post: the same need.
        const later = [
          logged("00:30", "review-post-retried", "its author asked for the post again"),
          logged("00:10", "held", "the hold"),
          gaveUp,
        ];
        expect((yield* full(unposted(), null, later, null, null, first.id)).id).toBe(first.id);
        // Given up again after the retry: a new need.
        const again = [logged("01:00", "review-post-given-up", "its post was given up"), ...later];
        const anew = yield* full(unposted(), null, again, null, null, first.id);
        expect(anew.id).not.toBe(first.id);
        // Dropped as the PR left the queue, then given up on its return: new again.
        const dropped = [logged("02:00", "review-post-dropped", "its post was dropped"), ...again];
        expect((yield* full(unposted(), null, dropped, null, null, anew.id)).id).not.toBe(anew.id);
      }),
  );
});

describe("a PR held by a review whose post is owed", () => {
  const ask = (
    reason: V1.HoldReasonView,
    posting: ReadonlyArray<number>,
    layer: number | null = null,
  ) =>
    decide(
      status(held(reason, layer)),
      Option.none(),
      [],
      Option.none(),
      Option.none(),
      Option.none(),
      posting,
    );

  it.effect(
    "waits where the review's hold is its post's to show, and only on that review's PR",
    () =>
      Effect.gen(function* () {
        for (const reason of [
          "review_changes",
          "review_asks",
          "review_failed",
          "review_unposted",
        ] as const) {
          expect((yield* ask(reason, [6])).need, reason).toEqual({
            kind: "wait",
            layer: null,
            detail: "MergeLoop is posting its review on GitHub",
          });
          // A stack's layer: that layer's post.
          expect((yield* ask(reason, [4], 4)).need, reason).toMatchObject({
            kind: "wait",
            layer: 4,
          });
          expect((yield* ask(reason, [6], 4)).need.kind, reason).not.toBe("wait");
          // Nothing owed: the review's own need.
          expect((yield* ask(reason, [])).need.kind, reason).not.toBe("wait");
        }
        // A hold that is no review's post to show: as before.
        for (const reason of ["unresolved_threads", "draft"] as const)
          expect((yield* ask(reason, [6])).need.kind, reason).not.toBe("wait");
        // Reviewing waits as it did, saying its own hold.
        expect((yield* ask("reviewing", [6])).need).toEqual({
          kind: "wait",
          layer: null,
          detail: "the hold",
        });
      }),
  );

  it.effect(
    "its wait is new as the review's end or a retry owes the post, the same across holds",
    () =>
      Effect.gen(function* () {
        const waitOf = (reason: V1.HoldReasonView, events: ReadonlyArray<NeedEvent>) =>
          Effect.map(
            decide(
              status(held(reason)),
              Option.none(),
              events,
              Option.none(),
              Option.none(),
              Option.none(),
              [6],
            ),
            (d) => d.id,
          );
        const sentBack = [logged("00:00", "review-sent-back", "sent 1 of 1 things back")];
        const asks = [logged("01:00", "review-asks", "asks a human about 1"), ...sentBack];
        expect(yield* waitOf("review_changes", sentBack)).not.toBe(
          yield* waitOf("review_changes", asks),
        );
        // Owed again by its author's retry: one wait, whichever hold the tick has saved.
        const retried = [
          logged("03:00", "review-post-retried", "its author asked for the post again"),
          logged("02:00", "review-post-given-up", "its post was given up"),
          ...sentBack,
        ];
        const before = yield* waitOf("review_unposted", retried);
        expect(yield* waitOf("review_changes", [logged("03:30", "held", "x"), ...retried])).toBe(
          before,
        );
        expect(before).not.toBe(yield* waitOf("review_changes", sentBack));
      }),
  );
});

describe("a PR held by a review whose agent answers a question in its threads", () => {
  const ask = (
    reason: V1.HoldReasonView,
    answering: ReadonlyArray<number>,
    o: {
      layer?: number | null;
      posting?: ReadonlyArray<number>;
      events?: ReadonlyArray<NeedEvent>;
    } = {},
  ) =>
    decide(
      status(held(reason, o.layer ?? null)),
      Option.none(),
      o.events ?? [],
      Option.none(),
      Option.none(),
      Option.none(),
      o.posting ?? [],
      answering,
    );

  it.effect("waits where the review that holds it takes questions, and only on that PR", () =>
    Effect.gen(function* () {
      for (const reason of ["review_changes", "review_asks"] as const) {
        expect((yield* ask(reason, [6])).need, reason).toEqual({
          kind: "wait",
          layer: null,
          detail: ANSWERING,
        });
        expect((yield* ask(reason, [4], { layer: 4 })).need, reason).toMatchObject({
          kind: "wait",
          layer: 4,
        });
        expect((yield* ask(reason, [6], { layer: 4 })).need.kind, reason).not.toBe("wait");
        expect((yield* ask(reason, [])).need.kind, reason).not.toBe("wait");
      }
      // A hold no question of the review's is part of: as before.
      for (const reason of [
        "review_failed",
        "review_unposted",
        "unresolved_threads",
        "draft",
      ] as const)
        expect((yield* ask(reason, [6])).need.kind, reason).not.toBe("wait");
      // A post owed waits as that, first.
      expect((yield* ask("review_changes", [6], { posting: [6] })).need.detail).toBe(
        "MergeLoop is posting its review on GitHub",
      );
    }),
  );

  it.effect(
    "begins anew only a hold whose review takes questions: a failed review's stays the same",
    () =>
      Effect.gen(function* () {
        const failed = [logged("00:10", "review-failed", "failed")];
        const dropped = [
          logged("00:20", "review-answered", "the answer about f1 was not posted"),
          ...failed,
        ];
        const idOf = (reason: V1.HoldReasonView, events: ReadonlyArray<NeedEvent>) =>
          Effect.map(ask(reason, [], { events }), (d) => d.id);
        expect(yield* idOf("review_failed", dropped)).toBe(yield* idOf("review_failed", failed));
        // A hold that takes questions begins anew.
        expect(yield* idOf("review_asks", dropped)).not.toBe(yield* idOf("review_asks", failed));
        // A post given up takes none either: its hold stays the same.
        const gaveUp = [logged("00:10", "review-post-given-up", "its post was given up")];
        const after = [
          logged("00:20", "review-answered", "the answer about f1 was not posted"),
          ...gaveUp,
        ];
        expect(yield* idOf("review_unposted", after)).toBe(yield* idOf("review_unposted", gaveUp));
      }),
  );

  it.effect("is a new need once the answer's reply settled, though the review is the same", () =>
    Effect.gen(function* () {
      const sentBack = [logged("00:00", "review-sent-back", "sent 1 of 1 things back")];
      const before = yield* ask("review_changes", [], { events: sentBack });
      const waiting = yield* ask("review_changes", [6], { events: sentBack });
      const answered = [logged("00:30", "review-answered", "answered q1 on f1"), ...sentBack];
      const after = yield* ask("review_changes", [], { events: answered });
      expect([before.need.kind, waiting.need.kind, after.need.kind]).toEqual([
        "threads",
        "wait",
        "threads",
      ]);
      expect(new Set([before.id, waiting.id, after.id]).size).toBe(3);
      // A later hold logged after it changes nothing: the answer began it.
      const logged_ = [logged("00:40", "held", "the hold"), ...answered];
      expect((yield* ask("review_changes", [], { events: logged_ })).id).toBe(after.id);
    }),
  );
});

describe("a review made for another branch", () => {
  const retargeted = status(held("review_retargeted"));

  it.effect("needs a person's push, begins as the queue logs it held, and waits on no post", () =>
    Effect.gen(function* () {
      expect(needOf(retargeted, Option.none())).toEqual({
        kind: "human",
        layer: null,
        detail: "the hold",
      });
      const heldAt = logged("00:10", "held", "the hold");
      const ended = logged("00:00", "review-sent-back", "sent back");
      const first = yield* full(retargeted, null, [heldAt, ended], null, null, null);
      expect(first.id).not.toBe((yield* full(retargeted, null, [ended], null, null, null)).id);
      const owed = yield* decide(
        retargeted,
        Option.none(),
        [],
        Option.none(),
        Option.none(),
        Option.none(),
        [6],
      );
      expect(owed.need.kind).toBe("human");
    }),
  );
  // As the lanes' view shows it: a stack's layer, or a PR, nothing posting for it.
  it.effect("needs a person's push on the layer it holds, and on a PR", () =>
    Effect.gen(function* () {
      for (const layer of [2, null]) {
        const { need } = yield* decide(
          status(held("review_retargeted", layer)),
          Option.none(),
          [],
          Option.none(),
          Option.none(),
          Option.none(),
          [],
        );
        expect(need, `${layer}`).toEqual({ kind: "human", layer, detail: "the hold" });
      }
    }),
  );
});
