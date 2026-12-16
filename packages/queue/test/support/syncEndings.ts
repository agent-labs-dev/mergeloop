// The endings a sync makes, against every cut of their steps and what a person does before the
// next step acts: each ending that began is finished once, with its own comment and reason, or,
// if its labels never went out, not at all, and decided again from what GitHub shows. A job's
// ejection, through its run's `ejecting`, is checked the same way, as a control.
//
// Each case is a crash-safety scenario (`crashSafety.ts`) cut once: an eviction before or after a
// GitHub call, an eviction at a commit, or a GitHub call that fails. At the first call after the
// cut a person acts on the ending's PRs, or does not: takes the trigger off, puts it back with the
// failed label still on or taken off, pushes a new head, or closes the PR. Then the repo runs
// until it is quiet, and its records are checked:
// - per enqueue of a PR, at most one ending, and one comment saying it, of its own reason; no
//   comment that the label was removed unless the person removed it;
// - a PR whose last record is the ending, and that no person relabelled, shows the ending's labels;
// - no ending mark is left.
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import { type Played, play, scenarios } from "./crashSafety.ts";
import { FAILED, TRIGGER } from "./FakeGitHub.ts";
import type { Run } from "./Run.ts";

/** An ending a scenario makes: its PRs, and how its comment begins. */
interface Making {
  readonly scenario: string;
  readonly prs: ReadonlyArray<number>;
  readonly said: string;
  /** Its labels once it is done: an ejection's failed label on, a drop's none of the trigger. */
  readonly ejects: boolean;
  /** A job's ending, through its run's `ejecting`: the control. */
  readonly job?: true;
}

export const MAKINGS: ReadonlyArray<Making> = [
  {
    scenario: "aForkStackIsEjectedWhole",
    prs: [1, 2],
    said: "Stacks with a PR from a fork",
    ejects: true,
  },
  {
    scenario: "aForkBehindItsTrunkThatCannotBePushedToIsEjected",
    prs: [1],
    said: "Ejected:",
    ejects: true,
  },
  {
    scenario: "aForkPrPushedSinceItsLabelIsDropped",
    prs: [1],
    said: "Dequeued:",
    ejects: false,
  },
  {
    scenario: "aForkPrWhoseWebhookNeverComesLeavesWhenItsWaitRunsOut",
    prs: [1],
    said: "Dequeued:",
    ejects: false,
  },
  {
    scenario: "aForkCarryingThePriorityLabelIsDropped",
    prs: [1],
    said: "Dequeued:",
    ejects: false,
  },
  {
    scenario: "aWaitingForkPushedToIsDroppedInTheSync",
    prs: [1],
    said: "Dequeued:",
    ejects: false,
  },
  {
    scenario: "aForkPrPushedToWhileQueuedIsDropped",
    prs: [1],
    said: "Dequeued:",
    ejects: false,
    job: true,
  },
  {
    scenario: "aFailedRequiredCheckEjects",
    prs: [1],
    said: "Ejected:",
    ejects: true,
    job: true,
  },
  {
    scenario: "aStackWhoseChecksFailIsEjectedWhole",
    prs: [1, 2],
    said: "Ejected:",
    ejects: true,
    job: true,
  },
];

/**
 * Main's own, kept failing until main fixes it (a follow-up): a job's fork drop marks nothing
 * before its labels, as a job's ejection does with its run's `ejecting`. Cut after its trigger
 * came off, the replay reads the drop as a person's removal and says so (`pushedReadAsCancelled`
 * in `crashSafety.ts`).
 */
export const mainsOwn = (m: Making, what: string, a: Act): boolean =>
  m.scenario === "aForkPrPushedToWhileQueuedIsDropped" &&
  (what === "an eviction after a call" || what === "an eviction at a commit") &&
  (a === "none" || a === "push");

export type Act = "none" | "untrigger" | "retrigger" | "retriggerClean" | "push" | "close";
export const ACTS: ReadonlyArray<Act> = [
  "none",
  "untrigger",
  "retrigger",
  "retriggerClean",
  "push",
  "close",
];

export type Cut =
  | { readonly kind: "evict"; readonly at: number; readonly when: "before" | "after" }
  | { readonly kind: "commit"; readonly at: number }
  | { readonly kind: "fail"; readonly at: number };

const act = (run: Run, m: Making, a: Act) => {
  const s = run.gh.state;
  for (const n of m.prs) {
    const pr = s.pr(n);
    switch (a) {
      case "none":
        break;
      case "untrigger":
        pr.labels = pr.labels.filter((l) => l !== TRIGGER);
        break;
      case "retrigger":
        if (!pr.labels.includes(TRIGGER)) pr.labels = [...pr.labels, TRIGGER];
        break;
      case "retriggerClean":
        pr.labels = [...pr.labels.filter((l) => l !== FAILED && l !== TRIGGER), TRIGGER];
        break;
      case "push":
        s.push(n, `pr-${n}-person`);
        break;
      case "close":
        pr.state = "CLOSED";
        break;
    }
  }
};

/** The scenario's whole run: how many calls and commits a cut can fall at. */
export const sizes = (m: Making) =>
  Effect.gen(function* () {
    const scenario = scenarios.find((s) => s.name === m.scenario);
    if (scenario === undefined) throw new Error(`no scenario ${m.scenario}`);
    const whole = yield* play(scenario);
    return { calls: whole.run.calls, commits: whole.run.commits };
  });

/** One case: the scenario cut at `cut`, a person doing `a` before the next step, then checked. */
export const endingCase = (m: Making, cut: Cut, a: Act) =>
  Effect.gen(function* () {
    const scenario = scenarios.find((s) => s.name === m.scenario);
    if (scenario === undefined) throw new Error(`no scenario ${m.scenario}`);
    let acted = false;
    let failedAt = -1;
    const played = yield* play(scenario, (run) => {
      if (cut.kind === "evict") run.fault = { at: cut.at, when: cut.when };
      if (cut.kind === "commit") run.commitFault = cut.at;
      const before = run.onCall;
      run.onCall = (n, name, args) =>
        Effect.gen(function* () {
          if (before !== undefined) yield* before(n, name, args);
          if (cut.kind === "fail" && n === cut.at) {
            run.gh.state.failNext.push(name);
            failedAt = n;
            return;
          }
          const after = cut.kind === "fail" ? failedAt >= 0 && n > failedAt : run.evictions > 0;
          if (after && !acted) {
            acted = true;
            act(run, m, a);
          }
        });
    });
    const o = played.outcome;
    try {
      check(o, m, cut, a);
    } catch (e) {
      if (process.env.DUMP !== undefined) {
        const { appendFileSync } = yield* Effect.promise(() => import("node:fs"));
        appendFileSync(process.env.DUMP, `${JSON.stringify({ m: m.scenario, cut, a, o })}\n`);
      }
      throw e;
    }
  }).pipe(Effect.provide(TestClock.layer()));

const check = (o: Played["outcome"], m: Making, cut: Cut, a: Act) => {
  const at = JSON.stringify(cut);
  // A person who put the trigger back decided again: a second ending is theirs.
  const most = a === "retrigger" || a === "retriggerClean" ? 2 : 1;
  const isEnding = (k: string) => (m.ejects ? k === "ejected" : k === "pushed" || k === "unpinned");
  for (const n of m.prs) {
    const events = o.events.filter(([p]) => p === n).map(([, k]) => k);
    // Per enqueue, and before the first, at most one ending of the step that began it.
    const segments: Array<Array<string>> = [[]];
    for (const k of events) {
      if (k === "enqueued") segments.push([]);
      (segments.at(-1) as Array<string>).push(k);
    }
    for (const seg of segments) {
      expect(seg.filter(isEnding).length, `${at} #${n}: once per enqueue`).toBeLessThanOrEqual(
        most,
      );
    }
    const comments = o.comments.filter(([p]) => p === n).map(([, b]) => b);
    // A PR whose last record is its ending says so, for its own reason: the status comment shows
    // a PR's last word (one GitHub refused gives way to the next).
    const last = events.filter((k) => k !== "dequeued").at(-1);
    if (last !== undefined && isEnding(last)) {
      expect(comments.at(-1)?.startsWith(m.said), `${at} #${n}: said why`).toBe(true);
    }
    if (a !== "untrigger") {
      expect(
        comments.filter((b) => b.startsWith("Left the queue: the `mergeloop` label was removed")),
        `${at} #${n}: no word of a removal nobody made`,
      ).toEqual([]);
    }
    const pr = o.prs.find(([p]) => p === n);
    const labels = (pr?.[2] ?? []) as ReadonlyArray<string>;
    // Its labels and its records agree, where no person changed the labels: ended, the ending's
    // labels; the ending's labels, ended. A PR closed before its ending was finished keeps what
    // labels went out: nothing decides of a closed PR again.
    // An ejection recorded is one whose failed label went out, whatever else a person did.
    if (m.ejects && last === "ejected" && a !== "retriggerClean" && pr?.[1] === "OPEN") {
      expect(labels.includes(FAILED), `${at} #${n}: ejected, its failed label on`).toBe(true);
    }
    if ((a === "none" || a === "push" || a === "close") && pr?.[1] === "OPEN") {
      const ended = last !== undefined && isEnding(last);
      const shows = !labels.includes(TRIGGER) && (!m.ejects || labels.includes(FAILED));
      expect(shows, `${at} #${n}: its labels are its records'`).toBe(ended);
    }
  }
  expect(
    o.marks.filter((r) => r.label.endsWith(":ending")),
    `${at}: no ending mark left`,
  ).toEqual([]);
};
