// When the review's wake asks the queue's tick at once: a post given up, or an answer that withdrew
// a finding once its reply is settled, so the reply and its thread are on GitHub before the queue
// acts on the withdrawal.

import type { PassAnswer } from "@mergeloop/review";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { wakeAnswerOf } from "../src/ReviewAlarm.ts";

const pass = (posts: PassAnswer["posts"]): PassAnswer =>
  ({
    due: [],
    posts,
    replies: [],
    limited: undefined,
    ran: undefined,
    own: undefined,
  }) as unknown as PassAnswer;

const ticks = (posts: PassAnswer["posts"]) =>
  wakeAnswerOf({ passes: [pass(posts)], next: Option.none() }).tick === true;

describe("the review wake's tick", () => {
  it("is asked once an answer that withdrew has its reply settled, however it settled", () => {
    for (const kind of ["answer sent", "answer dropped", "answer given up"] as const) {
      expect(ticks([{ kind, review: 1, question: "q1", withdrew: true }]), kind).toBe(true);
      expect(ticks([{ kind, review: 1, question: "q1", withdrew: false }]), kind).toBe(false);
    }
  });

  it("is not asked while the reply is still owed, nor for a post sent", () => {
    expect(ticks([{ kind: "waiting", review: 1, question: "q1", until: 5 }])).toBe(false);
    expect(ticks([{ kind: "left owed", review: 1, question: "q1", why: "502", next: 5 }])).toBe(
      false,
    );
    expect(ticks([{ kind: "posted", review: 1, skipped: [] }])).toBe(false);
    expect(ticks([{ kind: "given up", review: 1, why: "gone" }])).toBe(true);
  });
});
