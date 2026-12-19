// The endings a sync makes, against every cut of their steps and what a person does before the
// next step acts: each ending that began is finished once, with its own comment and reason, or,
// if its labels never went out, not at all, and decided again from what GitHub shows. A job's
// ejection, through its run's `ejecting`, is checked the same way, as a control.
//
// Each case is a crash-safety scenario (`crashSafety.ts`) cut once: an eviction before or after a
// GitHub call, an eviction at a commit, or a GitHub call that fails. At the first call after the
// cut a person acts on the ending's PRs, or does not: takes the trigger off, puts it back with the
// failed label still on or taken off, pushes a new head, or closes the PR; for an entry whose merge
// the tick resumed, merges it outside. From the ending's first
// label write on, the reads after the cut may lag, each way on its own: the next two snapshots,
// and the next four reads of each PR, current, one of the ending's label writes behind, or behind
// all of them. The next actor is the replayed step, a tick, or another PR's job step, whose sync
// reads the queue without writing a label. Then the repo runs until it is quiet, and its records
// are checked:
// - an ending whose mark was written is recorded exactly once, as that ending, with no exit of
//   another kind and no word of leaving, and the ending's labels on each PR the person acted on
//   before its records (a trigger put back then is the stated limit, taken off with the ending),
//   but a PR closed, which leaves as any PR that left does;
// - an ending cut before its mark: at most one per enqueue, and no comment that the label was
//   removed unless the person removed it;
// - no ending mark is left, and no lane keeps a merge intent for an entry it no longer has.
import { expect } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { type Played, play, scenarios } from "./crashSafety.ts";
import { FAILED, type Pr, TRIGGER } from "./FakeGitHub.ts";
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
  /** What a person may do besides `ACTS`: merge the PRs outside, for an entry with a merge intent. */
  readonly more?: ReadonlyArray<Act>;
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
    scenario: "aQueuedForkBlockedWhileAJobRunsIsEjected",
    prs: [2],
    said: "Ejected:",
    ejects: true,
  },
  {
    scenario: "aWaitingPrAGateRefusesIsEjected",
    prs: [2],
    said: "Ejected: MergeLoop cannot yet review",
    ejects: true,
  },
  {
    scenario: "aWaitingPrBillingCannotCheckIsEjectedWhenGithubTakesItsLabels",
    prs: [1],
    said: "Ejected: MergeLoop cannot yet check this workspace's plan",
    ejects: true,
  },
  {
    scenario: "aWaitingStackAGateRefusesIsEjectedWhole",
    prs: [2, 3],
    said: "Ejected: MergeLoop cannot yet review",
    ejects: true,
  },
  ...[
    "aPrAskedForBesideTheLaneAGateRefusesIsEjected",
    "aPrWhoseJobBesideTheLaneRunsAGateRefusesIsEjected",
    "aPrAGateRefusesInTheTickItsJobWouldStartIsEjected",
  ].map((scenario) => ({
    scenario,
    prs: [1],
    said: "Ejected: MergeLoop cannot yet check this workspace's plan",
    ejects: true,
  })),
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
  // Each sync ending decided for the entry whose merge the tick resumes (`shapes.ts`).
  {
    scenario: "resumed: a fork's drop, its labelling not its pin's",
    prs: [1],
    more: ["mergeOutside"],
    said: "Dequeued:",
    ejects: false,
  },
  {
    // Its fork layer, never queued, leaves twice, as main's does (`stacksRules`): not checked here.
    scenario: "resumed: a stack's ejection, a fork layer joining it",
    prs: [1, 2],
    more: ["mergeOutside"],
    said: "Stacks with a PR from a fork",
    ejects: true,
  },
  {
    scenario: "resumed: a fork's ejection, blocked behind its trunk",
    prs: [1],
    more: ["mergeOutside"],
    said: "Ejected:",
    ejects: true,
  },
];

/**
 * Main's own, kept failing until main fixes it (a follow-up): a job's fork drop marks nothing
 * before its labels, as a job's ejection does with its run's `ejecting`. Cut after its trigger
 * came off, the replay reads the drop as a person's removal and says so (`pushedReadAsCancelled`
 * in `crashSafety.ts`).
 */
export const mainsOwn = (
  m: Making,
  what: string,
  a: Act,
  lag: { readonly snapshot: Lag; readonly pull: Lag },
): boolean =>
  (m.scenario === "aForkPrPushedToWhileQueuedIsDropped" &&
    (what === "an eviction after a call" || what === "an eviction at a commit") &&
    (a === "none" || a === "push")) ||
  jobsLaggingReplay(m, a, lag);

/**
 * Main's own on the job path, kept failing as the control: a job's replay of a stack's `ejecting`
 * judges from its own read of each PR, and the tick's sync from the snapshot. A read behind the
 * ejection's trigger removal queues the stack again, and the next read takes the queue's own
 * removal for a person's (`the label was removed`). A person who took the trigger off, or closed
 * the PRs with the PR read current, leaves nothing for it to misread; a job's ejection of one PR
 * passes every lag.
 */
const jobsLaggingReplay = (
  m: Making,
  a: Act,
  lag: { readonly snapshot: Lag; readonly pull: Lag },
): boolean =>
  m.job === true &&
  m.scenario === "aStackWhoseChecksFailIsEjectedWhole" &&
  (lag.snapshot !== "current" || lag.pull !== "current") &&
  a !== "untrigger" &&
  !(a === "close" && lag.pull === "current");

export type Act =
  | "none"
  | "untrigger"
  | "retrigger"
  | "retriggerClean"
  | "push"
  | "close"
  | "mergeOutside";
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
      case "mergeOutside":
        pr.state = "MERGED";
        s.mergeCommits.set(n as never, `outside-${n}`);
        break;
    }
  }
};

/**
 * Where in the scenario's whole run a cut can fall about its ending: the calls from ten before its
 * first label write to ten after its last, and the commits made meanwhile.
 */
export const sizes = (m: Making) =>
  Effect.gen(function* () {
    const scenario = scenarios.find((s) => s.name === m.scenario);
    if (scenario === undefined) throw new Error(`no scenario ${m.scenario}`);
    const writes: Array<readonly [number, number]> = [];
    const whole = yield* play(scenario, (run) => {
      const before = run.onCall;
      run.onCall = (n, name, args) =>
        Effect.gen(function* () {
          if (before !== undefined) yield* before(n, name, args);
          const label = name === "addLabel" || name === "removeLabel";
          if (label && m.prs.includes(args[1] as number)) writes.push([n, run.commits]);
        });
    });
    const first = writes[0] ?? [1, 0];
    const last = writes.at(-1) ?? [whole.run.calls, whole.run.commits];
    return {
      calls: [Math.max(1, first[0] - 10), Math.min(whole.run.calls, last[0] + 10)] as const,
      commits: [Math.max(1, first[1] - 2), Math.min(whole.run.commits, last[1] + 6)] as const,
      // Before its first label write, no read can be behind one.
      firstWrite: first,
      // The commit of its records: from it on, no replay is left to judge.
      recorded: last[1] + 1,
    };
  });

/** How far behind the ending's own label writes a read of GitHub is, after the cut. */
export type Lag = "current" | "oneWriteBehind" | "allWritesBehind";
export const LAGS: ReadonlyArray<Lag> = ["current", "oneWriteBehind", "allWritesBehind"];

/** One case: the scenario cut at `cut`, a person doing `a` before the next step, then checked. */
export const endingCase = (
  m: Making,
  cut: Cut,
  a: Act,
  lag: { readonly snapshot: Lag; readonly pull: Lag } = { snapshot: "current", pull: "current" },
  recorded = Number.POSITIVE_INFINITY,
  /** The call of the ending's first label write, and the commit of its mark, just before it. */
  firstWrite: readonly [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
) =>
  Effect.gen(function* () {
    const scenario = scenarios.find((s) => s.name === m.scenario);
    if (scenario === undefined) throw new Error(`no scenario ${m.scenario}`);
    let acted = false;
    // Whether the person acted before the ending's records committed: its labels are then the
    // ending's, whatever they did.
    let early = false;
    let failedAt = -1;
    // The ending's PRs as they were before each of its label writes, by the write's call, and
    // whether GitHub refused the write: one refused changed nothing, so no read is behind it.
    const history: Array<readonly [number, ReadonlyArray<Pr>, boolean]> = [];
    // After the cut, the commit count at each of the ending's PRs' last landed label write.
    const rewritten = new Map<number, number>();
    const played = yield* play(scenario, (run) => {
      if (cut.kind === "evict") run.fault = { at: cut.at, when: cut.when };
      if (cut.kind === "commit") run.commitFault = cut.at;
      const before = run.onCall;
      run.onCall = (n, name, args) =>
        Effect.gen(function* () {
          if (before !== undefined) yield* before(n, name, args);
          const s = run.gh.state;
          const label = name === "addLabel" || name === "removeLabel";
          if (label && m.prs.includes(args[1] as number) && !acted) {
            const refused = s.refusesLabelWrite(
              name as "addLabel" | "removeLabel",
              args[1] as PrNumber,
            );
            history.push([
              n,
              m.prs.map((p) => ({ ...s.pr(p), labels: [...s.pr(p).labels] })),
              refused,
            ]);
          }
          if (label && m.prs.includes(args[1] as number) && acted) {
            if (!s.refusesLabelWrite(name as "addLabel" | "removeLabel", args[1] as PrNumber))
              rewritten.set(args[1] as number, run.committed);
          }
          // Once the replay wrote every PR's labels and committed since, a snapshot still behind
          // is behind the queue's finished writes: what follows any ending, cut or not
          // (`syncEndingLagAsMain`), and not this sweep's.
          if (m.prs.every((p) => (rewritten.get(p) ?? Number.POSITIVE_INFINITY) < run.committed))
            for (const p of m.prs) s.frozen.delete(p as PrNumber);
          if (cut.kind === "fail" && n === cut.at) {
            s.failNext.push(name);
            failedAt = n;
            return;
          }
          const after = cut.kind === "fail" ? failedAt >= 0 && n > failedAt : run.evictions > 0;
          if (after && !acted) {
            acted = true;
            // The writes GitHub took: each before this call, but one the cut kept from it.
            const kept = cut.kind === "evict" && cut.when === "before" ? cut.at : -1;
            const landed = history.filter(
              ([k, , refused]) => k < n && k !== kept && k !== failedAt && !refused,
            );
            const at = (l: Lag) =>
              l === "current" ? undefined : l === "oneWriteBehind" ? landed.at(-1) : landed[0];
            const snap = at(lag.snapshot);
            const pull = at(lag.pull);
            // Behind for the replay's tick and the next: two snapshots, and their reads. An
            // ending recorded before the cut has no replay: a read behind the queue's finished
            // writes then is what follows any ejection, cut or not, and not this sweep's.
            if (run.committed < recorded)
              m.prs.forEach((p, i) => {
                const was = snap?.[1][i];
                if (was !== undefined) s.frozen.set(p, [was, 2, "both"]);
                const read = pull?.[1][i];
                if (read !== undefined) s.frozenPulls.set(p, [read, 4]);
              });
            early = run.committed < recorded;
            act(run, m, a);
          }
        });
    });
    const o = played.outcome;
    // The cut came after the mark's commit: the queue had decided the ending.
    const marked = cut.kind === "commit" ? cut.at > firstWrite[1] : cut.at >= firstWrite[0];
    try {
      if (m.job !== true && marked) decided(o, m, cut, a, early);
      else check(o, m, cut, a);
      for (const [trunk, lane] of played.lanes) {
        const merging = Option.getOrNull(lane.merging);
        expect(
          merging === null || lane.entries.some((e) => e.number === merging.number),
          `${JSON.stringify(cut)}: ${trunk}'s merge intent is for an entry it has`,
        ).toBe(true);
      }
    } catch (e) {
      if (process.env.DUMP !== undefined) {
        const { appendFileSync } = yield* Effect.promise(() => import("node:fs"));
        appendFileSync(process.env.DUMP, `${JSON.stringify({ m: m.scenario, cut, a, o })}\n`);
      }
      throw e;
    }
  }).pipe(Effect.provide(TestClock.layer()));

/** What a PR's records say it left by. */
const EXITS = [
  "ejected",
  "dequeued",
  "merged",
  "merged-outside",
  "cancelled",
  "pushed",
  "unpinned",
];

/**
 * A sync's ending whose mark was written: the queue's decision, recorded exactly once, as that
 * ending, for that reason, with no exit of another kind and no word of leaving, whatever any read
 * showed, and whatever the person did; and no mark left. One act a read can show changes it: a PR
 * closed leaves as any PR that left does (or the ending is finished as decided if the read was too
 * far behind to show it). A PR the person acted on otherwise before the ending's records shows the
 * ending's labels: a trigger put back is the stated limit, taken off again with the ejection.
 */
const decided = (o: Played["outcome"], m: Making, cut: Cut, a: Act, early: boolean) => {
  const at = JSON.stringify(cut);
  const isEnding = (k: string) => (m.ejects ? k === "ejected" : k === "pushed" || k === "unpinned");
  for (const n of m.prs) {
    const events = o.events.filter(([p]) => p === n).map(([, k]) => k);
    const comments = o.comments.filter(([p]) => p === n).map(([, b]) => b);
    expect(
      comments.filter((b) => b.startsWith("Left the queue: the `mergeloop` label was removed")),
      `${at} #${n}: no word of a removal`,
    ).toEqual([]);
    if (a === "close" || a === "mergeOutside") {
      expect(
        events.filter(isEnding).length,
        `${at} #${n}: at most the decided ending`,
      ).toBeLessThanOrEqual(1);
      // Merged outside once the queue had decided: never taken for a merge of the queue's own.
      expect(
        comments.filter((b) => b.startsWith("Merged as ")),
        `${at} #${n}: no word of a merge of its own`,
      ).toEqual([]);
      continue;
    }
    const first = events.findIndex(isEnding);
    expect(first, `${at} #${n}: the decided ending recorded`).toBeGreaterThanOrEqual(0);
    // Its enqueue: from the enqueue before it to the next.
    const from = events.slice(0, first).lastIndexOf("enqueued") + 1;
    const next = events.indexOf("enqueued", first);
    const its = events.slice(from, next < 0 ? events.length : next);
    if (!early && (a === "retrigger" || a === "retriggerClean")) {
      // Labelled again after the ending was recorded: a new labelling, which the queue decides
      // afresh, as any. Only the decided ending must be there, first.
      expect(its.filter(isEnding).length, `${at} #${n}: decided, then theirs`).toBeLessThanOrEqual(
        2,
      );
      continue;
    }
    expect(its.filter(isEnding), `${at} #${n}: recorded exactly once`).toEqual([events[first]]);
    // A queued fork's drop leaves the lane as the sync records it: dequeued, with no comment.
    const other = its.filter(
      (k) => EXITS.includes(k) && !isEnding(k) && (m.ejects || k !== "dequeued"),
    );
    expect(other, `${at} #${n}: no exit of another kind`).toEqual([]);
    expect(
      comments.filter((b) => b.startsWith("Left the queue")),
      `${at} #${n}: no word of leaving`,
    ).toEqual([]);
    const said = comments.filter((b) => b.startsWith(m.said));
    expect(said.length, `${at} #${n}: said in its own words`).toBeGreaterThanOrEqual(1);
    if (early) {
      expect(said.length, `${at} #${n}: said once`).toBe(1);
      const labels = (o.prs.find(([p]) => p === n)?.[2] ?? []) as ReadonlyArray<string>;
      expect(labels.includes(TRIGGER), `${at} #${n}: the trigger off, as decided`).toBe(false);
      if (m.ejects) {
        expect(labels.includes(FAILED), `${at} #${n}: the failed label on, as decided`).toBe(true);
      }
    }
  }
  expect(
    o.marks.filter((r) => r.label.endsWith(":ending")),
    `${at}: no ending mark left`,
  ).toEqual([]);
};

/** A case whose cut came before any mark: nothing was decided, and the step decides again. */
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

/**
 * The sweep of `part` of `parts` of the endings: each cut in its window, each person's act, each
 * lag of the snapshot and of a PR's own read (a lag only from the ending's first label write on).
 */
export const sweepEndings = async (
  part: number,
  parts: number,
  describe: (name: string, body: () => void) => void,
  it: { effect: EffectTest; fails: EffectTest },
) => {
  const mine = MAKINGS.filter((_, i) => i % parts === part);
  const sized = await Promise.all(
    mine.map(
      async (m) =>
        [m, await Effect.runPromise(Effect.provide(sizes(m), TestClock.layer()))] as const,
    ),
  );
  describe(`an ending a step began, cut, share ${part + 1} of ${parts}`, () => {
    for (const [m, { calls, commits, firstWrite, recorded }] of sized) {
      const range = ([from, to]: readonly [number, number], least: number) =>
        Array.from(
          { length: Math.max(0, to - Math.max(from, least) + 1) },
          (_, i) => Math.max(from, least) + i,
        );
      for (const snapshot of LAGS) {
        for (const pull of LAGS) {
          const lagged = snapshot !== "current" || pull !== "current";
          const fromCall = lagged ? firstWrite[0] : 0;
          const fromCommit = lagged ? firstWrite[1] : 0;
          const cuts: Record<string, Array<Cut>> = {
            "an eviction before a call": range(calls, fromCall).map((at) => ({
              kind: "evict" as const,
              at,
              when: "before" as const,
            })),
            "an eviction after a call": range(calls, fromCall).map((at) => ({
              kind: "evict" as const,
              at,
              when: "after" as const,
            })),
            "an eviction at a commit": range(commits, fromCommit).map((at) => ({
              kind: "commit" as const,
              at,
            })),
            "a call that fails": range(calls, fromCall).map((at) => ({
              kind: "fail" as const,
              at,
            })),
          };
          for (const a of [...ACTS, ...(m.more ?? [])]) {
            for (const [what, all] of Object.entries(cuts)) {
              const test = mainsOwn(m, what, a, { snapshot, pull }) ? it.fails : it.effect;
              test(`${m.job === true ? "a job's: " : ""}${m.scenario}, ${what}, the person: ${a}, the snapshot ${snapshot}, a PR's read ${pull}`, () =>
                Effect.forEach(
                  all,
                  (cut) => endingCase(m, cut, a, { snapshot, pull }, recorded, firstWrite),
                  { discard: true },
                ));
            }
          }
        }
      }
    }
  });
};

type EffectTest = (name: string, body: () => Effect.Effect<void, unknown>) => void;
