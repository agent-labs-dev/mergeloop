// The generated model of one faulty PR among healthy ones: the Rust's one bound. One lane holds the
// faulty PR, alone or a layer of a stack, and healthy PRs behind it (one ahead of it too, for a
// faulty PR admitted and not started); a second lane holds a healthy PR of its own. The fault
// starts at a state of the faulty PR and lasts for ever, or heals after a while.
//
// Checked after every alarm:
// - at the tick, a PR whose read failed or disagreed has nothing decided of it that tick (its
//   set-aside and the record of its job's push aside); a run of it reads for itself;
// - an entry that keeps failing, for any reason, is ejected at `JOB_ERRORS_FOR`, naming what failed,
//   and not before;
// - every other PR of the lane merges once it is gone, within `BOUND`, in order; the other lane is
//   as without the fault;
// - exactly one exit per enqueue: a queued PR whose fault lasts ends once, and one that heals goes
//   on and ends once.
// A store that cannot record the faulty PR's ending (its commits refused for good) stops its lane:
// the stated limit, checked as such (the other lane goes on, nothing of it is stored, each distinct
// refusal is said once).
import type { PrNumber } from "@mergeloop/core";
import { Lane } from "@mergeloop/core";
import type { GitHub } from "@mergeloop/github";
import type { SandboxJob } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { expect } from "vitest";
import { JOB_ERRORS_FOR } from "../../src/Loop.ts";
import { FAILED, Fake, TRIGGER } from "./FakeGitHub.ts";
import { Run } from "./Run.ts";

/** Where the faulty PR is when its fault starts. */
export const STATES = [
  // GitHub answered its merge pending; and the run that waits on it after one failed poll.
  "mergeStatus",
  "resume",
  "queued",
  "admitted",
  "rebasing",
  "checks",
  "mergeAsked",
  "settling",
  "requeued",
] as const;
export type State = (typeof STATES)[number];

/** Alone, a layer of a stack of three, or a PR just out of a stack whose listing still names it. */
export const SHAPES = ["alone", "bottom", "middle", "top", "unstacked"] as const;
export type Shape = (typeof SHAPES)[number];

/** What is wrong with it. */
export const FAULTS = [
  // Its own reads fail.
  "readFails",
  // Its label history read is behind what the queue read of it.
  "readBehind",
  // Its label history does not add up.
  "readMiscounted",
  // Its stack's listing and its own read disagree about whether it is in the stack.
  "membership",
  // A check of every commit of its ending refuses it.
  "commitRefused",
  // GitHub refuses its label writes.
  "labelsRefused",
  // Its merge request fails.
  "mergeFails",
  // Its merge succeeds, and the reply is lost.
  "mergeReplyLost",
  // Its merge request fails once, and its reads do not add up after.
  "mergeThenUnread",
  // Its job never answers.
  "jobSilent",
] as const;
/**
 * Every method of the GitHub service the loop may call, from the interface itself: a fault of
 * each, or why none can be one PR's. A method added to the interface fails to compile here until it
 * is classified.
 */
export const METHODS: Readonly<Record<keyof GitHub["Service"], "fault" | `none: ${string}`>> = {
  installationId: "none: the App's, not a PR's",
  configFile: "none: the repo's config, read for every PR at once",
  snapshot: "none: the repo's listing, every PR at once",
  pullRequest: "fault",
  labelHistory: "fault",
  stackLayers: "fault",
  branchSha: "fault",
  pullHead: "fault",
  behind: "fault",
  diffId: "fault",
  commits: "fault",
  awaitingApproval: "fault",
  changesUnder: "fault",
  branchRules: "none: the trunk's rules, every PR's",
  checks: "fault",
  workflowsRunning: "fault",
  checkListing: "fault",
  fixesUsed: "fault",
  checkFailures: "fault",
  failedJobs: "fault",
  rerunFailedJobs: "fault",
  merge: "fault",
  mergeStatus: "fault",
  mergedAs: "fault",
  mergeState: "fault",
  createBranch: "none: a batch's branch; batches are not ported",
  deleteBranch: "none: a batch's branch; batches are not ported",
  fastForwardBranch: "none: a batch's branch; batches are not ported",
  mergeIntoBranch: "none: a batch's branch; batches are not ported",
  openDraftPr: "none: a batch's draft PR; batches are not ported",
  commitTree: "none: a batch's tree; batches are not ported",
  createLabel: "none: the repo's labels, every PR's",
  addLabel: "fault",
  removeLabel: "fault",
  stickyComment: "fault",
  commitMessages: "fault",
  prBody: "fault",
  unresolvedThreads: "fault",
  setBody: "fault",
  dismissReviewsMarked: "fault",
  approve: "fault",
};

/** Each method that can be one PR's fault: every call about the faulty PR fails. */
export const METHOD_FAULTS = (Object.keys(METHODS) as Array<keyof GitHub["Service"]>)
  .filter((m) => METHODS[m] === "fault")
  .map((m) => `fails:${m}` as const);

export type Fault = (typeof FAULTS)[number] | (typeof METHOD_FAULTS)[number];

export const LASTING = ["forever", "heals"] as const;
export type Lasting = (typeof LASTING)[number];

export interface Case {
  readonly state: State;
  readonly shape: Shape;
  readonly priority: boolean;
  readonly fork: boolean;
  readonly fault: Fault;
  readonly lasting: Lasting;
}

/** The faults of what the queue reads, or of what it commits: nothing about the PR may change. */
const UNKNOWING: ReadonlyArray<Fault> = [
  "readFails",
  "readBehind",
  "readMiscounted",
  "membership",
  "commitRefused",
  "mergeReplyLost",
  "mergeThenUnread",
];

/**
 * Each healthy PR merges within this long of its labelling: the longest a faulty run keeps its
 * lane, a silent job's two deadlines (the default `jobTimeout` of 40 minutes) across
 * `JOB_ERRORS_FOR`, and the healthy PRs' own runs.
 */
export const BOUND =
  2 * Duration.toMillis(Duration.minutes(40)) + Duration.toMillis(Duration.minutes(20));
/** A fault that heals lasts this long. */
export const HEAL_AFTER = Duration.toMillis(Duration.minutes(12));

const pr = (n: number) => n as PrNumber;
const AHEAD = pr(10);
const STACK = pr(30);
const LAYERS = [pr(20), pr(21), pr(22)] as const;
const BEHIND = [pr(40), pr(41)] as const;
const OTHER = pr(50);
const BIG = 1_000_000;

/** The faulty PR, and the unit it is in. */
export const faulty = (c: Case): PrNumber => {
  switch (c.shape) {
    case "alone":
    case "bottom":
    case "unstacked":
      return LAYERS[0];
    case "middle":
      return LAYERS[1];
    case "top":
      return LAYERS[2];
  }
};
const stacked = (c: Case) => c.shape !== "alone" && c.shape !== "unstacked";

/** Whether the case is one: a state and a fault that can meet, on a shape that has them. */
export const valid = (c: Case): boolean => {
  if (c.fault.startsWith("fails:")) return validDerived(c);
  if (c.state === "mergeStatus" || c.state === "resume") return false;
  // A stack with a PR from a fork is ejected, once: no state of it to reach.
  if (c.fork && c.shape !== "alone") return false;
  // A layer settles only below the top a stack merged at.
  if (c.state === "settling" && !(c.shape === "bottom" || c.shape === "middle")) return false;
  // Only a stack, or the listing of one, can disagree about its layers.
  if (c.fault === "membership" && c.shape === "alone") return false;
  // The merge's faults start at its merge; the job's at its start; a requeue's is its reads.
  const merge =
    c.fault === "mergeFails" || c.fault === "mergeReplyLost" || c.fault === "mergeThenUnread";
  if (merge && c.state !== "mergeAsked") return false;
  if (c.state === "mergeAsked" && !merge && !UNKNOWING.includes(c.fault)) return false;
  if (c.fault === "jobSilent" && !(c.state === "queued" || c.state === "admitted")) return false;
  if (c.state === "settling" && !["readFails", "commitRefused"].includes(c.fault)) return false;
  if (c.state === "mergeAsked" && c.fault === "readBehind") return false;
  if (c.state === "requeued" && (c.fork || merge || c.fault === "jobSilent")) return false;
  // The fake cannot take back the count the queue saw: a history behind does not heal.
  if (c.fault === "readBehind" && c.lasting === "heals") return false;
  return true;
};

/**
 * A method's fault meets the faulty PR where it reads GitHub: queued, at each phase of its job,
 * its merge pending, a resume run, settling; alone, or a stack's middle layer; a fork alone. Not
 * admitted (as queued, behind another), requeued (as queued), unstacked (its stack's listing is
 * its own fault), and not an ejection waiting: that ending reads nothing that can fail (`finish`).
 */
const validDerived = (c: Case): boolean => {
  if (c.priority) return false;
  if (c.state === "admitted" || c.state === "requeued") return false;
  if (!(c.shape === "alone" || c.shape === "middle")) return false;
  if (c.fork && c.shape !== "alone") return false;
  if (c.state === "settling" && c.shape !== "middle") return false;
  return true;
};

/**
 * Main's own limits, which this model marks rather than asserts fixed (each a follow-up): for such a
 * case it checks only that nothing of the PR is decided unread and that the other lane goes on.
 */
export const limit = (c: Case): string | undefined => {
  if (c.lasting !== "forever") return undefined;
  const early = ["queued", "rebasing", "checks", "mergeAsked"].includes(c.state);
  const merges =
    c.fault === "mergeFails" || (c.fault === "fails:merge" && c.shape === "alone" && early);
  if (merges) return "a merge GitHub keeps failing holds its lane";
  if (c.fault === "mergeThenUnread") return "a merge whose PR cannot be read holds its lane";
  // A lane's active entry is read as main reads it: a read of it that keeps failing fails the
  // lane's part of each tick.
  const starts = ["rebasing", "checks"].includes(c.state);
  if (c.fault === "fails:stackLayers" && c.shape === "middle" && starts)
    return "a stack whose layers' read keeps failing holds its lane";
  const forkRead =
    (c.fault === "fails:awaitingApproval" && early && c.state !== "mergeAsked") ||
    (c.fault === "fails:pullHead" && starts) ||
    (c.fault === "readFails" && (starts || c.state === "admitted"));
  if (c.fork && forkRead) return "a fork's own read failing in the sync fails its trunk's tick";
  const pends = c.state === "mergeStatus" || c.state === "resume";
  if (c.fault === "fails:mergeStatus" && pends && c.shape === "alone")
    return "a resumed merge whose status keeps failing is asked again";
  return undefined;
};

export const ALL: ReadonlyArray<Case> = STATES.flatMap((state) =>
  SHAPES.flatMap((shape) =>
    [false, true].flatMap((priority) =>
      [false, true].flatMap((fork) =>
        [...FAULTS, ...METHOD_FAULTS].flatMap((fault) =>
          LASTING.map((lasting) => ({ state, shape, priority, fork, fault, lasting })),
        ),
      ),
    ),
  ),
).filter(valid);

const encodeEntry = Schema.encodeSync(Lane.Entry);

/** The entry as isolation compares it: without what a stop, a parking, or a wait may change. */
const asKept = (e: Lane.Entry | undefined) =>
  e === undefined
    ? "none"
    : JSON.stringify(
        encodeEntry({
          ...e,
          state: e.state.kind === "active" ? { kind: "waiting" } : e.state,
        }),
      );

/** The fake as the case starts it. */
const setUp = (c: Case) =>
  new Fake((s) => {
    s.addBranch("release");
    s.config = Option.some("version: 1\nbranches: [release]\n");
    if (c.state === "admitted") s.addPr(AHEAD);
    const f = faulty(c);
    if (stacked(c)) {
      // For a fault of its label or its reads, its own layer without the trigger: the queue labels
      // it, and reads it on its own. Otherwise the snapshot shows it, its stack too.
      const own = ["labelsRefused", "readFails", "readMiscounted", "readBehind"].includes(c.fault);
      s.addStack(STACK, [...LAYERS], own ? LAYERS.filter((n) => n !== f) : [...LAYERS]);
    } else if (c.shape === "unstacked") {
      s.addStack(STACK, [LAYERS[1]], [LAYERS[1]]);
      s.addPr(f);
    } else if (c.fork) {
      s.addForkPr(f);
    } else {
      s.addPr(f);
    }
    if (c.priority) s.pr(f).labels = [...s.pr(f).labels, `${TRIGGER}:priority`];
    for (const n of BEHIND) s.addPr(n);
    if (c.priority) s.pr(BEHIND[1]).labels = [...s.pr(BEHIND[1]).labels, `${TRIGGER}:priority`];
    s.addPr(OTHER);
    s.retarget(OTHER, "release");
    if (c.state === "requeued") {
      s.pr(f).labels = [FAILED];
      s.push(f, `pr-${f}-v2`);
    }
  });

/** The healthy PRs of the faulty PR's lane, in the order they merge. */
const healthyOrder = (c: Case): Array<PrNumber> => [
  // A priority PR first, wherever it is; then by place.
  ...(c.priority ? [BEHIND[1]] : []),
  ...(c.state === "admitted" ? [AHEAD] : []),
  ...(c.priority ? [BEHIND[0]] : [...BEHIND]),
];

/** The other lane's PR's events in a run of the case without its fault. */
const baselines = new Map<string, ReadonlyArray<string>>();

const otherKinds = (run: Run) => run.kinds(OTHER);

const play = (c: Case, withFault: boolean) =>
  Effect.gen(function* () {
    const f = faulty(c);
    const run = c.fork ? Run.new(setUp(c)).withForksLabeled() : Run.new(setUp(c));
    const s = run.gh.state;
    const healthy = healthyOrder(c);
    let armed = false;
    let healed = false;
    let armedAt = -1;
    let at: { readonly entry: string; readonly labels: number } | undefined;
    let kindsAt = 0;
    let wasRunning = false;
    let ejectedAt = -1;
    let entryNow: string | undefined;
    let unread = false;
    let polls = 0;
    // Whether a read about it failed in this alarm: the alarm decides nothing of it.
    let failedNow = false;
    // Whether the fault armed inside this alarm's call: what the step decided before it stands.
    let armedNow = false;
    let kindsBefore = 0;
    // Its history read behind: the queue counted more of it than any read shows.
    let behind = false;
    const labelWrites = () =>
      [...run.gh.writes("addLabel"), ...run.gh.writes("removeLabel")].filter((w) => w[1] === f)
        .length;
    // The job driver: the script's, but a faulty PR's job never answers while its fault lasts.
    run.rebase.custom = (job: SandboxJob) => {
      run.rebase.rebases = 0;
      const result =
        job.task === "rebase"
          ? run.rebase.rebase(job, job.conflicts)
          : job.task === "fix"
            ? run.rebase.fix(job, job.layer, job.head)
            : run.rebase.recheck(job, job.layer, job.head);
      const silent = armed && !healed && c.fault === "jobSilent" && job.number === unitOf(c);
      return silent ? { result, after: Duration.days(365) } : { result };
    };
    const live = () => withFault && armed && !healed;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        const of = args[1];
        // The merge's faults start at its merge; a settling layer's at its stack's.
        const merging = name === "merge" && of === topOf(c);
        // Its merge answered pending a few polls; one poll failing turns its run into a resume run.
        const pends = c.state === "mergeStatus" || c.state === "resume";
        if (pends && merging) s.mergePending = 4;
        if (pends && name === "mergeStatus" && of === topOf(c)) {
          polls += 1;
          if (c.state === "resume" && polls === 1) s.failNext.push("mergeStatus");
          const at = c.state === "resume" ? 2 : 1;
          if (withFault && !armed && polls === at) {
            armAt({ ...last, kinds: -1 });
            armedNow = true;
          }
        }
        if (
          withFault &&
          merging &&
          !armed &&
          (c.state === "mergeAsked" || c.state === "settling")
        ) {
          armAt({ ...last, kinds: -1 });
          armedNow = true;
        }
        if (!live()) return;
        // Every read about it: by its number, its branch, or its heads.
        const aboutIt =
          of === f || (typeof of === "string" && (of === `pr-${f}` || of.startsWith(`pr-${f}-`)));
        // A method's fault: every call of it about the faulty PR, or its stack, fails.
        const ofStack = stacked(c) && of === STACK;
        if (c.fault === `fails:${name}` && (aboutIt || ofStack)) {
          s.failNext.push(name);
          failedNow = true;
        }
        if (c.fault === "readFails" && aboutIt && READS.includes(name)) {
          s.failNext.push(name);
          failedNow = true;
        }
        if (c.fault === "mergeFails" && merging) s.failNext.push("merge");
        if (c.fault === "mergeReplyLost" && merging) s.mergeFails = Option.some("after");
        if (c.fault === "mergeThenUnread" && merging && !unread) {
          unread = true;
          s.failNext.push("merge");
          s.miscounted.set(f, BIG);
        }
      });
    /** What the last step saw: where a fault armed inside an alarm starts from. */
    let last = { now: 0, kinds: 0, entry: "none" };
    const armAt = (from: typeof last) => {
      armed = true;
      armedAt = from.now;
      kindsAt = from.kinds;
      at = { entry: from.entry, labels: labelWrites() };
      // A PR just out of its stack: the stack's listing still names it while the fault lasts.
      if (c.shape === "unstacked") s.staleStacks.set(STACK, [[LAYERS[1], f], BIG]);
      switch (c.fault) {
        case "readBehind":
          behind = true;
          break;
        case "readMiscounted":
          s.miscounted.set(f, BIG);
          break;
        case "membership":
          if (stacked(c)) s.staleStacks.set(STACK, [LAYERS.filter((n) => n !== f), BIG]);
          break;
        case "commitRefused":
          run.defect.exits = (n) => (n === f ? 0 : 1);
          break;
        case "labelsRefused":
          s.refusingLabelsOn.push(f);
          break;
        default:
          break;
      }
    };
    const arm = Effect.gen(function* () {
      armAt({
        now: yield* Clock.currentTimeMillis,
        kinds: (yield* unitKinds).length,
        entry: asKept(yield* entryOf),
      });
    });
    const heal = () => {
      healed = true;
      // A silent job's answer, a year out, is no more: its run's deadline ended it.
      run.rebase.completions = run.rebase.completions.filter((x) => x.at - armedAt < 86_400_000);
      behind = false;
      s.laggingTimelines.delete(f);
      s.miscounted.delete(f);
      s.staleStacks.delete(STACK);
      s.refusingLabelsOn = s.refusingLabelsOn.filter((n) => n !== f);
      s.mergeFails = Option.none();
      delete run.defect.exits;
    };
    const unitKinds = Effect.map(run.events(), (es) =>
      es
        .filter(([n]) => (stacked(c) ? [...LAYERS, STACK] : [f]).includes(n as PrNumber))
        .map(([, k]) => k),
    );
    const entryOf = Effect.flatMap(RepoStore, (store) =>
      Effect.map(store.loadLane("main"), (l) => l.entries.find((e) => Lane.prs(e).includes(f))),
    );
    return yield* Effect.gen(function* () {
      const store = yield* RepoStore;
      const start = yield* Clock.currentTimeMillis;
      if (c.state === "requeued") {
        yield* store.transaction(store.setLabelHead(f, `retry-checks:${FAILED}`, `pr-${f}-v0`));
      }
      if (withFault && (c.state === "queued" || c.state === "requeued")) yield* arm;
      yield* run.webhook();
      const step = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        // What is decided of its unit is decided of it: its stack's layers, and the stack.
        const kinds = yield* unitKinds;
        if (withFault && !armed) {
          if (c.state === "admitted" && kinds.includes("enqueued")) yield* arm;
          if (c.state === "rebasing" && kinds.includes("rebasing")) yield* arm;
          if (c.state === "checks" && kinds.includes("published")) yield* arm;
        }
        // A fault armed inside a call starts at the end of its alarm: what that step decided
        // before it, it decided on reads that were usable.
        if (kindsAt === -1) {
          kindsAt = kinds.length;
          at = { entry: asKept(yield* entryOf), labels: labelWrites() };
        }
        // Its own reads failing leave its snapshot read usable: what fails is what this alarm
        // read of it, so the alarm commits nothing of it.
        if (c.fault === "readFails" && failedNow && !armedNow && c.shape !== "alone") {
          // Its ejection at `JOB_ERRORS_FOR` is the one decision made of it unread.
          const allowed = ["set-aside", "published", "ejected"];
          expect(
            kinds.slice(kindsBefore).filter((k) => !allowed.includes(k)),
            `${JSON.stringify(c)}: an alarm that failed a read of #${f}`,
          ).toEqual([]);
        }
        failedNow = false;
        armedNow = false;
        kindsBefore = kinds.length;
        const ejected = kinds.slice(kindsAt).includes("ejected");
        // A run of it reads for itself: what the tick holds out is held at the tick only.
        const running = Option.exists(yield* (yield* QueueStore).run("main"), (r) => {
          const run = r as {
            readonly unit?: { readonly number: number };
            readonly merge?: { readonly number: number };
          };
          return (run.unit ?? run.merge)?.number === unitOf(c);
        });
        const ran = running || wasRunning;
        wasRunning = running;
        // What a run of it decided, on its own reads, is not checked against the tick's hold.
        if (ran && at !== undefined) {
          kindsAt = kinds.length;
          at = { entry: asKept(yield* entryOf), labels: labelWrites() };
        }
        if (
          live() &&
          !ejected &&
          !ran &&
          UNKNOWING.includes(c.fault) &&
          c.fault !== "readFails" &&
          at !== undefined
        ) {
          const since = kinds.slice(kindsAt);
          if (c.fault === "commitRefused") {
            // A refused commit is one of its ending: anything else of it commits, never its exit.
            expect(
              (yield* run.exits()).filter(([n]) => n === f),
              `#${f} exits`,
            ).toEqual([]);
          } else {
            // `published` records a push its job made before the fault: unrecorded, the queue
            // would take its own push for a person's.
            const allowed = ["set-aside", "published", "restarted"];
            expect(
              since.filter((k) => !allowed.includes(k)),
              `${JSON.stringify(c)}`,
            ).toEqual([]);
            expect(labelWrites(), `label writes of #${f}`).toBe(at.labels);
            const entry = asKept(yield* entryOf);
            entryNow = entry;
            if (entry !== "none" && at.entry !== "none") {
              expect(entry, `#${f}'s entry`).toBe(at.entry);
            }
          }
        }
        // Ejected for what kept failing: not before `JOB_ERRORS_FOR` since it began.
        if (withFault && armed && ejected && ejectedAt < 0) {
          ejectedAt = now;
          expect(now - armedAt, `#${f} ejected at the bound`).toBeGreaterThanOrEqual(
            Duration.toMillis(JOB_ERRORS_FOR),
          );
        }
        if (behind && live()) {
          const q = yield* QueueStore;
          yield* (yield* RepoStore).transaction(q.sawLabels([[f, BIG]], now));
        }
        // The entry is read once an alarm: for the check above, or for a fault armed next.
        last = { now, kinds: kinds.length, entry: entryNow ?? asKept(yield* entryOf) };
        entryNow = undefined;
        const merged = run.merged();
        const stops = withFault && c.fault === "commitRefused" && c.lasting === "forever";
        for (const n of stops ? [] : healthy) {
          if (!merged.includes(n)) expect(now - start, `#${n} merges in time`).toBeLessThan(BOUND);
        }
        if (live() && c.lasting === "heals" && now - armedAt >= HEAL_AFTER) heal();
        // A store that cannot record its ending stops its lane (the stated limit): the other lane
        // goes on, and nothing wrong is stored.
        if (stops) return now - start >= BOUND;
        const healthyDone = healthy.every((n) => merged.includes(n)) && merged.includes(OTHER);
        if (!healthyDone) return false;
        // Without the fault, the run is only the other lane's: it ends once all have merged.
        if (!withFault) return true;
        // For ever: what keeps failing ends it, at the bound or as GitHub answers; then there is
        // nothing more to watch.
        if (c.lasting === "forever") {
          if (kinds.includes("enqueued") && (yield* run.exits()).some(([n]) => n === f)) {
            return true;
          }
          const since = armed ? armedAt : start;
          return now - since >= BOUND;
        }
        return healed;
      });
      yield* run.alarms(step, 3_000);
      const merged = run.merged();
      const stops = withFault && c.fault === "commitRefused" && c.lasting === "forever";
      if (stops) {
        expect(merged, "the other lane goes on").toContain(OTHER);
        // A store that cannot record its ending: nothing of it is stored.
        if (c.fault === "commitRefused") {
          expect(
            (yield* run.exits()).filter(([n]) => n === f),
            `nothing of #${f} stored`,
          ).toEqual([]);
        }
        return;
      }
      expect(
        merged.filter((n) => healthy.includes(n)),
        "the healthy PRs merge in order",
      ).toEqual(healthy);
      const kinds = yield* otherKinds(run);
      if (!withFault) baselines.set(key(c), kinds);
      else expect(kinds, "the other lane as without the fault").toEqual(baselines.get(key(c)));
      // Queued, what keeps failing ends it, once; never queued, nothing is decided of it.
      // A merged stack's layer whose merge cannot be read stays settling, asked each tick, holding
      // no lane: it ends once GitHub answers.
      const settles =
        c.state === "settling" || c.state === "mergeAsked" || c.fault === "fails:mergeState";
      const queued = (yield* unitKinds).includes("enqueued");
      if (withFault && c.lasting === "forever" && queued && !(settles && stacked(c))) {
        // GitHub's answer for good: it ends, once.
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === f)),
          3_000,
        );
        expect(
          (yield* run.exits()).filter(([n]) => n === f),
          `#${f} ends once`,
        ).toHaveLength(1);
      }
      if (withFault && c.lasting === "heals") {
        // Once healed it goes on, and ends once.
        yield* run.alarms(
          Effect.map(run.exits(), (es) => es.some(([n]) => n === f)),
          3_000,
        );
        yield* run.quiet(400);
        const exits = (yield* run.exits()).filter(([n]) => n === f);
        expect(exits, `#${f} ends once`).toHaveLength(1);
        // A method that failed until it healed, before the bound: it went on, its clock clear.
        if (c.fault.startsWith("fails:")) {
          expect(exits[0]?.[1], `#${f} went on`).not.toBe("ejected");
          const since = yield* (yield* QueueStore).failingSince("main", unitOf(c));
          expect(Option.isNone(since), `#${f}'s error time cleared`).toBe(true);
        }
      }
    }).pipe(Effect.provide(run.layer));
  });

/** The reads of one PR, by its number, the fault fails: its branch and checks read as ever. */
const READS = ["pullRequest", "mergeState", "pullHead"];

const topOf = (c: Case): PrNumber => (stacked(c) ? LAYERS[2] : faulty(c));
const unitOf = (c: Case): PrNumber => (stacked(c) ? STACK : faulty(c));
const key = (c: Case) => `${c.state}/${c.shape}/${c.priority}/${c.fork}`;

/**
 * A case, its run without the fault first. One of main's marked limits (`limit`) is expected to
 * fail its checks: once it no longer does, the limit is gone, and the case says so.
 */
export const check = (c: Case) => {
  const both = Effect.gen(function* () {
    if (!baselines.has(key(c))) yield* play(c, false);
    yield* play(c, true);
  });
  const why = limit(c);
  if (why === undefined) return both;
  return Effect.matchCauseEffect(both, {
    onFailure: () => Effect.void,
    onSuccess: () => Effect.die(new Error(`main's limit no longer holds: ${why}`)),
  });
};
export const name = (c: Case): string =>
  `${c.fault} ${c.lasting}, from ${c.state}, ${c.shape}${c.priority ? ", priority" : ""}${c.fork ? ", fork" : ""}${limit(c) === undefined ? "" : ` (main's limit: ${limit(c)})`}`;

/** The five reviewer tests, as points of the model. */
export const POINTS: ReadonlyArray<Case> = [
  // A stack whose layer's trigger GitHub refuses.
  {
    state: "queued",
    shape: "middle",
    priority: false,
    fork: false,
    fault: "labelsRefused",
    lasting: "forever",
  },
  // A layer whose read does not add up.
  {
    state: "queued",
    shape: "middle",
    priority: false,
    fork: false,
    fault: "readMiscounted",
    lasting: "forever",
  },
  // A failed layer re-queued while its stack's listing disagrees, and just unstacked with its read failing.
  {
    state: "requeued",
    shape: "middle",
    priority: false,
    fork: false,
    fault: "membership",
    lasting: "forever",
  },
  {
    state: "requeued",
    shape: "unstacked",
    priority: false,
    fork: false,
    fault: "readFails",
    lasting: "forever",
  },
  // A merge whose request fails, its PR unread after.
  {
    state: "mergeAsked",
    shape: "alone",
    priority: false,
    fork: false,
    fault: "mergeThenUnread",
    lasting: "forever",
  },
  // A priority PR whose commits a check refuses.
  {
    state: "queued",
    shape: "alone",
    priority: true,
    fork: false,
    fault: "commitRefused",
    lasting: "forever",
  },
  // A PR out of its stack whose listing still names it: its own read says no stack.
  {
    state: "requeued",
    shape: "unstacked",
    priority: false,
    fork: false,
    fault: "membership",
    lasting: "forever",
  },
  // A running stack whose listing drops its layer, while the layer's own read keeps it.
  {
    state: "checks",
    shape: "bottom",
    priority: false,
    fork: false,
    fault: "membership",
    lasting: "forever",
  },
];

/**
 * The normal run's sample: the cases no other test of the normal run catches a defect of (a stack's
 * listing naming a PR out of it; a running stack's listing dropping a layer; a merge GitHub keeps
 * failing). The points, and every other case, run with the sweeps.
 */
export const sample = (): ReadonlyArray<Case> =>
  ALL.filter(
    (c) =>
      !c.priority &&
      !c.fork &&
      c.lasting === "forever" &&
      ((c.fault === "membership" && c.state === "requeued" && c.shape === "unstacked") ||
        (c.fault === "membership" && c.state === "checks" && c.shape === "bottom") ||
        (c.fault === "mergeFails" && c.state === "mergeAsked" && c.shape === "alone")),
  );

/** The `shard`-th of `of` shards of the whole model, for the sweeps. */
export const shard = (n: number, of: number): ReadonlyArray<Case> =>
  ALL.filter((_, i) => i % of === n);
