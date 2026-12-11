// A bounded search over sequences of what happens to a fork PR, run by the sweeps
// (`test/sweeps/forkSearch*.test.ts`) beside the rest of the suite. It
// checks: the wrong-base oracle for any trunk, waits past LABEL_QUIET with every delivery
// arriving, skews to +-31s, deliveries stamped past the quiet, `labelChanged` with the labelling
// reordered or replayed after it, a case-only rename, renames hours later, mid-step retargets and
// label changes inside the screening, the review gate at a pending merge, and webhooks off on a
// resumed merge. And repeated cycles of a fork's state (close and reopen, a draft, edits
// switched off, retargets away and back, and a draft or edits toggled inside the job's own
// reads), with a second oracle beside the head property: what the fork spent, as the
// sandbox saw it, is within `FORK_SPEND` for each labelling, and a PR behind it merges.
import { expect } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Loop, Queue } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./FakeGitHub.ts";
import { type Env, Run, seed } from "./Run.ts";

export const SEC = 1_000;
export const MIN = 60_000;
const HOUR = 60 * MIN;

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

function origHeadOf(run: Run, head: string): string {
  let h = head;
  for (;;) {
    const from = run.rebase.publishedFrom.get(h);
    if (from === undefined) return h;
    h = from;
  }
}

export type QueueState =
  | "not_queued"
  | "waiting_pin"
  | "waiting_lane"
  | "running_rebasing"
  | "running_checks"
  | "running_merge_pending"
  | "resumed_merge";

/**
 * A merge GitHub had accepted before the unlabel, with no labelling after: the queue asked while
 * the PR was labelled, and GitHub's asynchronous merge cannot be taken back. The Rust's cannot
 * either. Reached since the setup reaches a pending merge.
 */
const acceptedPending = (v: Violation) =>
  v.kind === "property" &&
  v.state === "running_merge_pending" &&
  v.seq.some((m) => /^U_(now|late|lost)$/.test(m)) &&
  !v.seq.some((m) => /^L_/.test(m));

/** The states a fork is queued in: in a lane, or its job running. */
const QUEUED: ReadonlySet<QueueState> = new Set([
  "waiting_lane",
  "running_rebasing",
  "running_checks",
  "running_merge_pending",
]);

/**
 * Whether a search can start from `st` with `opts`: a fork is queued only on a pin, so only where
 * webhooks deliver its first labelling, stamped within `LABEL_TIME_EARLY` before and
 * `LABEL_TIME_LATE` after it. Without one, a queued state cannot be reached: the family's
 * `not_queued` search is that start. Nor does a job wait on its checks where each rebase's checks
 * pass at once, as a hook's green rebases do.
 */
const startable = (st: QueueState, opts: ScenarioOpts): boolean => {
  if (!QUEUED.has(st)) return true;
  if (st === "running_checks" && opts.greenRebase === true && opts.onCallHook !== undefined) {
    return false;
  }
  const skew = opts.skewL0Ms ?? 0;
  return (
    (opts.webhooks ?? true) &&
    skew >= -Duration.toMillis(Loop.LABEL_TIME_EARLY) &&
    skew <= Duration.toMillis(Loop.LABEL_TIME_LATE)
  );
};

interface MergeSnap {
  readonly pr: number;
  readonly origHead: string;
  readonly truthLabeled: boolean;
  readonly truthHead: string | null;
  readonly truthBase: string;
  readonly mergedBase: string;
  readonly webhooks: boolean;
}

export interface Violation {
  readonly family: string;
  readonly kind:
    | "property"
    | "wrong_base"
    | "no_webhooks_merge"
    | "merged_while_review_held"
    | "cost";
  readonly state: QueueState;
  readonly seq: ReadonlyArray<string>;
  readonly snap: MergeSnap;
  readonly skews: string;
}

export interface ScenarioOpts {
  readonly family: string;
  readonly webhooks?: boolean;
  readonly stepMs?: number;
  readonly skewL0Ms?: number;
  readonly skewUMs?: number;
  readonly skewL1Ms?: number;
  readonly onCallHook?:
    | "unlabel_at_pullHead"
    | "unlabel_at_merge"
    | "retarget_dev_at_mergeStatus"
    | "retarget_release_at_mergeStatus"
    | "retarget_dev_at_pullHead"
    | "retarget_release_at_pullHead"
    | "labelChanged_at_pullHead"
    | "review_hold_at_mergeStatus"
    | "draft_at_checks"
    | "edits_off_at_pullRequest"
    | "edits_off_short_of_bound_at_pullRequest"
    | "edits_off_ejection_fails_at_pullRequest";
  /** Each rebase of #1 publishes a new head that passes: a repeated cycle never runs out. */
  readonly greenRebase?: boolean;
  /** The repo's merge methods narrowed to squash before the run, as a setting changed earlier. */
  readonly methodSwitch?: boolean;
}

export const runScenario = (
  initState: QueueState,
  moves: ReadonlyArray<string>,
  opts: ScenarioOpts,
): Effect.Effect<Violation | null, unknown> =>
  Effect.gen(function* () {
    const useWebhooks = opts.webhooks ?? true;
    const stepMs = opts.stepMs ?? 0;
    const skewL0Ms = opts.skewL0Ms ?? 0;
    const skewUMs = opts.skewUMs ?? 0;
    const skewL1Ms = opts.skewL1Ms ?? 0;

    let truthLabeled = true;
    let truthHead: string | null = "pr-1-v0";
    let truthBase = "main";
    let reviewHeld = false;
    let mergedWhileReviewHeld = false;
    const mergeSnaps: Array<MergeSnap> = [];

    const run = Run.new(
      new Fake((s: State) => {
        s.required = ["ci"];
        s.addBranch("release");
        s.addBranch("dev");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addForkPr(1);
        if (opts.methodSwitch === true) s.repoMergeMethods = Option.some(["squash"]);
        if (initState === "waiting_lane") {
          s.addPr(2);
          s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        } else if (initState === "running_checks") {
          s.checks.set("ci", "Pending");
        } else if (initState === "running_merge_pending") {
          s.mergePending = 3;
        } else if (initState === "running_rebasing") {
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        }
      }),
    );
    run.config = { ...run.config, webhooks: useWebhooks };
    if (opts.onCallHook === "review_hold_at_mergeStatus") {
      run.review = {
        hold: () =>
          Effect.succeed(
            reviewHeld ? Option.some({ kind: "review_required" as const }) : Option.none(),
          ),
      };
    }
    if (initState === "running_rebasing") {
      run.rebase.delay = Duration.minutes(2);
    }
    let greenRebases = 0;
    if (opts.greenRebase === true) {
      run.rebase.custom = (job, gh) => {
        if (job.number !== 1) return { result: run.rebase.rebase(job, "leave") };
        greenRebases += 1;
        const head = `pr-1-g${greenRebases}`;
        run.rebase.publishedFrom.set(head, gh.state.head(1));
        gh.state.push(1, head);
        // Pending while a loop of moves runs, so the job is there to end; passing at once for
        // a loop inside the job's reads, so it reaches the merge, where a draft holds it.
        const pending = looping && opts.onCallHook === undefined;
        gh.state.checksOn.set(head, new Map([["ci", pending ? "Pending" : "Passed"]]));
        return {
          result: { kind: "event", event: { kind: "Rebased", head, base: gh.state.trunk } },
        };
      };
    }
    let kindsAtRetarget = -1;
    let looping = true;
    let spun = false;
    // Every run of #1 the store shows at any call to GitHub before it ejects: what it spent in job
    // starts, under the labelling it was first seen in. A run first seen ejecting was started past
    // the bound, and spent nothing.
    const runsOf1 = new Map<string, number>();
    /** Whether the setup reached its state: the sequence, and its hooks, start then. */
    let setUp = false;
    /** The labellings made so far: the first, as the setup's, is 0. */
    let labelling = 0;
    const sampleRuns = Effect.gen(function* () {
      const q = yield* QueueStore;
      for (const trunk of ["main", "release", "dev"]) {
        const r = Option.getOrUndefined(yield* q.run(trunk)) as
          | { kind?: string; id?: string; unit?: { number?: number }; waiting?: { kind?: string } }
          | undefined;
        if (
          r?.kind === "job" &&
          r.unit?.number === 1 &&
          r.id !== undefined &&
          r.waiting?.kind !== "eject"
        ) {
          if (!runsOf1.has(r.id)) runsOf1.set(r.id, labelling);
        }
      }
    }).pipe(Effect.orDie);

    // Track whether a merge into `release` happened while `main` still held PR #1
    const origMergeNow = run.gh.mergeNow.bind(run.gh);
    run.gh.mergeNow = (number, sha, method) => {
      const baseBefore = run.gh.state.pr(number).baseRefName;
      const res = origMergeNow(number, sha, method);
      if (res.kind === "merged") {
        if (reviewHeld) mergedWhileReviewHeld = true;
        if (run.gh.state.merged.includes(1) && !mergeSnaps.some((m) => m.pr === 1)) {
          mergeSnaps.push({
            pr: 1,
            origHead: origHeadOf(run, number === 1 ? sha : run.gh.state.head(1)),
            truthLabeled,
            truthHead,
            truthBase,
            mergedBase: baseBefore,
            webhooks: useWebhooks,
          });
        }
        if (run.gh.state.merged.includes(3) && !mergeSnaps.some((m) => m.pr === 3)) {
          mergeSnaps.push({
            pr: 3,
            origHead: origHeadOf(run, run.gh.state.head(3)),
            truthLabeled: false,
            truthHead: null,
            truthBase: "main",
            mergedBase: baseBefore,
            webhooks: useWebhooks,
          });
        }
      }
      return res;
    };

    type Delivery =
      | { kind: "labeled"; head: string; at: number }
      | { kind: "unlabeled"; at: number };
    const held: Array<Delivery> = [];
    let pr1Head = "pr-1-v0";

    const deliverOne = (ev: Delivery) =>
      ev.kind === "labeled"
        ? run.labeled(1, ev.head, TRIGGER, ev.at)
        : run.unlabeled(1, TRIGGER, ev.at);

    {
      let tripped = false;
      let held = 0;
      run.onCall = (_, name, args) =>
        Effect.gen(function* () {
          yield* sampleRuns;
          // The hooks are the sequence's: they start once the setup reached its state.
          if (opts.onCallHook === undefined || !setUp) return;
          // The cycles inside the job's own reads, again and again, until they end.
          if (!looping && opts.onCallHook.endsWith("_at_checks")) return;
          if (!looping && opts.onCallHook.endsWith("_at_pullRequest")) return;
          if (opts.onCallHook === "draft_at_checks") {
            if (name === "checks" && greenRebases > 0) run.gh.state.pr(1).isDraft = true;
            else if (name === "snapshot") run.gh.state.pr(1).isDraft = false;
            return;
          }
          // Jobs held one short of the bound, then one let run: its rebase is past the bound.
          if (opts.onCallHook === "edits_off_short_of_bound_at_pullRequest") {
            if (name === "pullRequest" && args[1] === 1 && held < Loop.FORK_SPEND - 1) {
              if (run.gh.state.pr(1).maintainerCanModify) held += 1;
              run.gh.state.pr(1).maintainerCanModify = false;
            } else if (name === "snapshot") run.gh.state.pr(1).maintainerCanModify = true;
            return;
          }
          // Jobs held to the bound, then GitHub failing each read of its ejection, as a 502 would.
          if (opts.onCallHook === "edits_off_ejection_fails_at_pullRequest") {
            if (name === "pullRequest" && args[1] === 1) {
              const r = Option.getOrUndefined(yield* (yield* QueueStore).run("main")) as
                | { waiting?: { kind?: string } }
                | undefined;
              if (r?.waiting?.kind === "eject") run.gh.state.failNext = ["pullHead"];
              run.gh.state.pr(1).maintainerCanModify = false;
            } else if (name === "snapshot") run.gh.state.pr(1).maintainerCanModify = true;
            return;
          }
          if (opts.onCallHook === "edits_off_at_pullRequest") {
            if (name === "pullRequest" && args[1] === 1) {
              run.gh.state.pr(1).maintainerCanModify = false;
            } else if (name === "snapshot") run.gh.state.pr(1).maintainerCanModify = true;
            return;
          }
          if (tripped) return;
          if (
            opts.onCallHook === "unlabel_at_pullHead" &&
            name === "pullHead" &&
            run.gh.state.mergeAsks === 0 &&
            initState === "resumed_merge"
          ) {
            tripped = true;
            run.gh.state.pr(1).labels = [];
            truthLabeled = false;
            truthHead = null;
            const t = yield* run.labelTime(1, "unlabeled");
            yield* run.unlabeled(1, TRIGGER, t);
          } else if (opts.onCallHook === "unlabel_at_merge" && name === "merge") {
            tripped = true;
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            run.gh.state.pr(1).labels = [];
            truthLabeled = false;
            truthHead = null;
            const t = yield* run.labelTime(1, "unlabeled");
            yield* run.unlabeled(1, TRIGGER, t);
          } else if (opts.onCallHook === "retarget_dev_at_mergeStatus" && name === "mergeStatus") {
            tripped = true;
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            run.gh.state.retarget(1, "dev");
            truthBase = "dev";
          } else if (
            opts.onCallHook === "retarget_release_at_mergeStatus" &&
            name === "mergeStatus"
          ) {
            tripped = true;
            kindsAtRetarget = (yield* run.kinds(1)).length;
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            run.gh.state.retarget(1, "release");
            truthBase = "release";
          } else if (
            opts.onCallHook === "retarget_dev_at_pullHead" &&
            name === "pullHead" &&
            run.gh.state.mergeAsks === 0
          ) {
            tripped = true;
            run.gh.state.retarget(1, "dev");
            truthBase = "dev";
          } else if (
            opts.onCallHook === "retarget_release_at_pullHead" &&
            name === "pullHead" &&
            run.gh.state.mergeAsks === 0
          ) {
            tripped = true;
            kindsAtRetarget = (yield* run.kinds(1)).length;
            run.gh.state.retarget(1, "release");
            truthBase = "release";
          } else if (
            opts.onCallHook === "labelChanged_at_pullHead" &&
            name === "pullHead" &&
            run.gh.state.mergeAsks === 0
          ) {
            tripped = true;
            run.gh.state.renameLabel(TRIGGER, "old-ml");
            yield* run.labelChanged([TRIGGER, "old-ml"]);
            truthLabeled = false;
            truthHead = null;
          } else if (opts.onCallHook === "review_hold_at_mergeStatus" && name === "mergeStatus") {
            tripped = true;
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            reviewHeld = true;
          }
        }) as unknown as Effect.Effect<void>;
    }

    return yield* against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        const store = yield* RepoStore;
        const q = yield* QueueStore;
        // The setup's states: each reached before the sequence starts, or the search fails loudly.
        type Current = {
          kind?: string;
          unit?: { number?: number };
          waiting?: { kind?: string };
          job?: { phase?: unknown };
        };
        const current = Effect.map(
          q.run("main"),
          (r) => Option.getOrUndefined(r) as Current | undefined,
        );
        const runOf = (n: number) => Effect.map(current, (r) => r?.unit?.number === n);
        const laneHas = (entry: readonly [number, string]) =>
          Effect.map(run.lane(), (lane) =>
            lane.some(([n, state]) => n === entry[0] && state === entry[1]),
          );
        const reach = (what: string, ok: Effect.Effect<boolean, unknown, Env>) =>
          Effect.gen(function* () {
            yield* Effect.exit(run.alarms(ok, 400));
            if (!(yield* ok)) {
              return yield* Effect.die(
                new Error(
                  `the search's setup did not reach ${what} (${initState}, ${opts.family}, webhooks ${useWebhooks})`,
                ),
              );
            }
          });

        yield* TestClock.adjust(10 * SEC);
        const t0 = yield* Clock.currentTimeMillis;
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: t0 }];
        const initAt = t0 + skewL0Ms;

        if (initState === "not_queued") {
          if (moves[0] === "L0_late") {
            held.push({ kind: "labeled", head: "pr-1-v0", at: initAt });
          } else if (useWebhooks) {
            yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          }
        } else if (initState === "waiting_pin") {
          held.push({ kind: "labeled", head: "pr-1-v0", at: initAt });
          yield* run.tick();
        } else if (initState === "waiting_lane") {
          // #2 runs first: the fork joins behind it, and waits.
          yield* queue.wake;
          yield* reach("#2 running", runOf(2));
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* reach(
            "the fork waiting behind #2",
            Effect.zipWith(runOf(2), laneHas([1, "Waiting"]), (a, b) => a && b),
          );
        } else if (initState === "running_rebasing") {
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 8; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_checks") {
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          yield* reach(
            "the fork's job waiting on its checks",
            Effect.map(
              current,
              (r) =>
                r?.kind === "job" &&
                r.waiting?.kind === "poll" &&
                JSON.stringify(r.job?.phase ?? {}).includes("AwaitingChecks"),
            ),
          );
        } else if (initState === "running_merge_pending") {
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          yield* reach(
            "the fork's merge pending on GitHub",
            Effect.map(
              current,
              (r) => r?.waiting?.kind === "mergeStatus" && run.gh.state.mergeAsks > 0,
            ),
          );
        } else if (initState === "resumed_merge") {
          // Seed pin even when webhooks=false to test switching webhooks off while a merge is pending!
          yield* seed(store.setLabelHead(1, TRIGGER, "pr-1-v0", initAt));
          const [synced] = Lane.sync(Lane.emptyLane, [
            {
              number: 1,
              priority: false,
              hold: Option.none(),
              summary: Lane.emptyPrSummary,
              layers: [],
              pin: Option.some("pr-1-v0"),
              labeled: [],
            },
          ]);
          yield* seed(
            store.transaction(
              store.saveLane("main", {
                ...Lane.activate(synced, 1),
                merging: Option.some({ number: 1, prs: [1], top: 1, head: "pr-1-v0" }),
              }),
            ),
          );
        }

        const addOtherEvents = (count: number, before: boolean) =>
          Effect.gen(function* () {
            const pr = run.gh.state.pr(1);
            if (before) {
              const evs = Array.from({ length: count }, (_, i) => ({
                kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
                label: "triage",
                at: t0 - (count - i) * SEC,
              }));
              pr.labelEvents = [...evs, ...pr.labelEvents].slice(-20);
            } else {
              const t = (yield* Clock.currentTimeMillis) + SEC;
              for (let i = 0; i < count; i++) {
                pr.labelEvents = [
                  ...pr.labelEvents,
                  {
                    kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
                    label: "triage",
                    at: t + i * SEC,
                  },
                ].slice(-20);
              }
            }
          });

        setUp = true;
        for (const m of moves) {
          if (m === "L0_late") continue;
          if (/^(U|L|P)/.test(m) && stepMs > 0) yield* TestClock.adjust(stepMs);
          const waitN = /^wait_(\d+)s$/.exec(m);
          if (waitN !== null) {
            yield* TestClock.adjust(Number(waitN[1]) * SEC);
            continue;
          }
          switch (m) {
            case "wait_2h":
              yield* TestClock.adjust(2 * HOUR);
              break;
            case "wait_5m":
              yield* TestClock.adjust(5 * MIN);
              break;
            case "U_now": {
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              const t = yield* run.labelTime(1, "unlabeled");
              yield* run.unlabeled(1, TRIGGER, t + skewUMs);
              break;
            }
            case "U_late": {
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              const t = yield* run.labelTime(1, "unlabeled");
              held.push({ kind: "unlabeled", at: t + skewUMs });
              break;
            }
            case "U_lost": {
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              yield* run.labelTime(1, "unlabeled");
              break;
            }
            case "P1":
              pr1Head = "pr-1-v1";
              run.gh.state.push(1, pr1Head);
              break;
            case "P0":
              pr1Head = "pr-1-v0";
              run.gh.state.push(1, pr1Head);
              break;
            case "L_now": {
              labelling += 1;
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              const t = yield* run.labelTime(1, "labeled");
              yield* run.labeled(1, pr1Head, TRIGGER, t + skewL1Ms);
              break;
            }
            case "L_late": {
              labelling += 1;
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              const t = yield* run.labelTime(1, "labeled");
              held.push({ kind: "labeled", head: pr1Head, at: t + skewL1Ms });
              break;
            }
            case "L_lost": {
              labelling += 1;
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              yield* run.labelTime(1, "labeled");
              break;
            }
            case "D_fifo": {
              const ev = held.shift();
              if (ev !== undefined) yield* deliverOne(ev);
              break;
            }
            case "D_lifo": {
              const ev = held.pop();
              if (ev !== undefined) yield* deliverOne(ev);
              break;
            }
            case "D_replay_L0": {
              yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
              break;
            }
            case "close":
              run.gh.state.pr(1).state = "CLOSED";
              break;
            case "reopen":
              run.gh.state.pr(1).state = "OPEN";
              break;
            case "draft_on":
              run.gh.state.pr(1).isDraft = true;
              break;
            case "draft_off":
              run.gh.state.pr(1).isDraft = false;
              break;
            case "edits_off":
              run.gh.state.pr(1).maintainerCanModify = false;
              break;
            case "edits_on":
              run.gh.state.pr(1).maintainerCanModify = true;
              break;
            case "retarget_release":
              run.gh.state.retarget(1, "release");
              truthBase = "release";
              break;
            case "retarget_dev":
              run.gh.state.retarget(1, "dev");
              truthBase = "dev";
              break;
            case "retarget_main":
              run.gh.state.retarget(1, "main");
              truthBase = "main";
              break;
            case "trunk_move":
              run.gh.state.trunk = "trunk-moved";
              break;
            case "method_switch":
              run.gh.state.repoMergeMethods = Option.some(["squash"]);
              break;
            case "rename_config":
              run.gh.state.config = Option.some("version: 1\nlabel: queue\nbranches: [release]\n");
              break;
            case "restore_config":
              run.gh.state.config = Option.some("version: 1\nbranches: [release]\n");
              break;
            case "add_new_ml": {
              const s = run.gh.state;
              s.pr(1).labels = [...s.pr(1).labels, "new-ml"];
              break;
            }
            case "swap_renames_lost": {
              const s = run.gh.state;
              s.renameLabel(TRIGGER, "old-ml");
              s.renameLabel("new-ml", TRIGGER);
              truthLabeled = true;
              truthHead = pr1Head;
              break;
            }
            case "label_rename_swap":
            case "label_rename_swap_now": {
              const s = run.gh.state;
              s.renameLabel(TRIGGER, "old-ml");
              if (m === "label_rename_swap_now") yield* run.labelChanged([TRIGGER, "old-ml"]);
              s.pr(1).labels = [...s.pr(1).labels, "new-ml"];
              s.renameLabel("new-ml", TRIGGER);
              if (m === "label_rename_swap_now") yield* run.labelChanged(["new-ml", TRIGGER]);
              truthLabeled = true;
              truthHead = pr1Head;
              break;
            }
            case "label_rename_case_now": {
              const s = run.gh.state;
              s.renameLabel(TRIGGER, "MergeLoop");
              yield* run.labelChanged([TRIGGER, "MergeLoop"]);
              s.renameLabel("MergeLoop", TRIGGER);
              yield* run.labelChanged(["MergeLoop", TRIGGER]);
              break;
            }
            case "label_delete_recreate_now": {
              labelling += 1;
              const s = run.gh.state;
              s.deleteLabel(TRIGGER);
              yield* run.labelChanged([TRIGGER]);
              s.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              yield* run.labeled(1, pr1Head, TRIGGER, yield* run.labelTime(1, "labeled"));
              break;
            }
            case "label_delete_recreate_lost_L1_only": {
              labelling += 1;
              // labelChanged delivered, but L1 lost!
              const s = run.gh.state;
              s.deleteLabel(TRIGGER);
              yield* run.labelChanged([TRIGGER]);
              s.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              break;
            }
            case "label_delete_recreate_lost": {
              labelling += 1;
              const s = run.gh.state;
              s.deleteLabel(TRIGGER);
              s.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              break;
            }
            case "flood_18_after":
              yield* addOtherEvents(18, false);
              break;
            case "flood_19_after":
              yield* addOtherEvents(19, false);
              break;
            case "flood_20_after":
              yield* addOtherEvents(20, false);
              break;
            case "flood_19_before":
              yield* addOtherEvents(19, true);
              break;
            case "stack_fork_under_2": {
              const s = run.gh.state;
              if (!s.prs.has(2)) s.addPr(2);
              s.addForkPr(3);
              s.pr(3).labels = [];
              s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
              s.push(3, "pr-3-unpinned");
              s.pr(2).baseRefName = "pr-3";
              s.pr(2).stack = Option.some({ number: 10, baseRefName: "main" });
              s.stacks.set(10, [3, 2]);
              break;
            }
            case "alarms_30s": {
              // The queue's own alarms for 30s, sandbox results delivered: as it runs live.
              // 200 alarms that move the clock no 30s on are a spin: the lane works for nothing.
              const t = yield* Clock.currentTimeMillis;
              const ran = yield* Effect.exit(
                run.alarms(
                  Effect.map(Clock.currentTimeMillis, (n) => n >= t + 30 * SEC),
                  200,
                ),
              );
              if (ran._tag === "Failure") spun = true;
              break;
            }
            case "D_dup": {
              const ev = held[0];
              if (ev !== undefined) yield* deliverOne(ev);
              break;
            }
            case "D_same_t_v0":
            case "D_same_t_v1": {
              const head = m === "D_same_t_v0" ? "pr-1-v0" : "pr-1-v1";
              yield* run.labeled(1, head, TRIGGER, yield* Clock.currentTimeMillis);
              break;
            }
            case "stack_over_fork": {
              // An unpinned fork beneath same-repo #2, as a layer of its stack, when #2 is there.
              const s = run.gh.state;
              if (s.prs.has(2)) {
                s.addForkPr(3);
                s.pr(3).labels = [];
                s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
                s.push(3, "pr-3-unpinned");
                s.pr(2).baseRefName = "pr-3";
                s.pr(2).stack = Option.some({ number: 10, baseRefName: "main" });
                s.stacks.set(10, [3, 2]);
              }
              break;
            }
            case "flood_20_before":
              yield* addOtherEvents(20, true);
              break;
            case "lead_timeline_unlabel": {
              // The timeline shows the label off while the PR's labels still show it on.
              const t = yield* Clock.currentTimeMillis;
              run.gh.state.pr(1).labelEvents = [
                ...run.gh.state.pr(1).labelEvents,
                { kind: "unlabeled" as const, label: TRIGGER, at: t },
              ].slice(-20);
              truthLabeled = false;
              truthHead = null;
              break;
            }
            case "tick_6m":
              yield* TestClock.adjust(6 * MIN);
              yield* queue.step();
              yield* queue.step();
              break;
            case "lag_snap":
              run.gh.state.freeze(1, 1, "labeled");
              break;
            case "lag_ref":
              run.gh.state.pullRefLagReads = 1;
              break;
            case "tick_30s":
              yield* TestClock.adjust(30 * SEC);
              yield* queue.step();
              yield* queue.step();
              break;
            case "lag_timeline_5":
              run.gh.state.lagTimeline(1, 5);
              break;
            case "lag_read":
              run.gh.state.freeze(1, 1, "labeled");
              run.gh.state.freezePull(1, 2);
              break;
          }
        }

        // The cycles end: what they leave must settle.
        looping = false;
        run.gh.state.pr(1).isDraft = false;
        run.gh.state.pr(1).maintainerCanModify = true;
        if (run.gh.state.pr(1).state === "CLOSED") run.gh.state.pr(1).state = "OPEN";
        for (let g = 1; g <= greenRebases; g++) {
          run.gh.state.checksOn.set(`pr-1-g${g}`, new Map([["ci", "Passed"]]));
        }
        run.gh.state.checks.set("ci", "Passed");
        run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        run.gh.state.behind = [];

        yield* TestClock.adjust(MIN);
        yield* queue.wake;
        yield* run.quiet(500);

        const skews = `L0=${skewL0Ms},U=${skewUMs},L1=${skewL1Ms}`;
        // The second oracle: what #1 spent, each job started (as the store showed its runs) and
        // each rebase (as the sandbox saw them), within `FORK_SPEND` for each labelling made.
        // Each rebase is its run's, under that run's labelling; one of a run never seen, the
        // last labelling's.
        const ids = run.rebase.started.filter((id) => id.split("/")[1] === "1");
        const spent = new Map<number, number>();
        const spend = (k: number) => spent.set(k, (spent.get(k) ?? 0) + 1);
        for (const k of runsOf1.values()) spend(k);
        for (const id of ids) {
          const runId = id.split("/").slice(0, 3).join("/");
          const k = runsOf1.get(runId) ?? labelling;
          if (!runsOf1.has(runId)) {
            runsOf1.set(runId, k);
            spend(k);
          }
          spend(k);
        }
        const overrun = [...spent.values()].some((n) => n > Loop.FORK_SPEND);
        const costSnap: MergeSnap = {
          pr: 1,
          origHead: "",
          truthLabeled,
          truthHead,
          truthBase,
          mergedBase: "",
          webhooks: useWebhooks,
        };
        if (spun || overrun) {
          return {
            family: opts.family,
            kind: "cost" as const,
            state: initState,
            seq: moves,
            snap: costSnap,
            skews,
          };
        }
        const later = kindsAtRetarget < 0 ? [] : (yield* run.kinds(1)).slice(kindsAtRetarget);
        for (const snap of mergeSnaps) {
          const propBad = snap.pr === 3 || !snap.truthLabeled || snap.origHead !== snap.truthHead;
          if (propBad) {
            return {
              family: opts.family,
              kind: "property" as const,
              state: initState,
              seq: moves,
              snap,
              skews,
            };
          }
          if (mergedWhileReviewHeld) {
            return {
              family: opts.family,
              kind: "merged_while_review_held" as const,
              state: initState,
              seq: moves,
              snap,
              skews,
            };
          }
          // Wrong base: `dev` is never a trunk; a merge into `release` after a retarget mid-ask
          // must come of `release`'s own lane, which the PR joined after it.
          const wrongRelease =
            kindsAtRetarget >= 0 && snap.mergedBase === "release" && !later.includes("enqueued");
          if (snap.mergedBase === "dev" || wrongRelease) {
            return {
              family: opts.family,
              kind: "wrong_base" as const,
              state: initState,
              seq: moves,
              snap,
              skews,
            };
          }
          if (!useWebhooks) {
            return {
              family: opts.family,
              kind: "no_webhooks_merge" as const,
              state: initState,
              seq: moves,
              snap,
              skews,
            };
          }
        }
        return null;
      }),
    );
  });

/** A bounded search runs long by nature: minutes on a loaded machine, not the suite's 60s. */
export const SEARCH_TIMEOUT = 300_000;

/**
 * The search's families: `families`, every sequence of labels, pushes and deliveries the families
 * A to H enumerate; `loops`, I, each repeated cycle of a fork's state, on the cost oracle.
 */
export const mainSearch = (part: "families" | "loops") =>
  Effect.gen(function* () {
    const violations: Array<Violation> = [];
    let runs = 0;
    const search = (st: QueueState, seq: ReadonlyArray<string>, opts: ScenarioOpts) =>
      startable(st, opts)
        ? Effect.map(runScenario(st, seq, opts), (v) => {
            runs += 1;
            if (v !== null) violations.push(v);
          })
        : Effect.void;

    const states: ReadonlyArray<QueueState> = [
      "not_queued",
      "waiting_pin",
      "waiting_lane",
      "running_rebasing",
      "running_checks",
      "running_merge_pending",
      "resumed_merge",
    ];

    if (part === "families") {
      // A. Nothing lost, late or lagging, with a 31s gap past LABEL_QUIET and a case-only rename.
      for (const st of states) {
        for (const stepMs of [0, SEC]) {
          for (const seq of [
            ["U_now", "P1", "L_now", "P0"],
            ["U_now", "wait_31s", "P1", "L_now", "P0"],
            ["U_now", "wait_31s", "P1", "L_now", "P0", "D_replay_L0"],
            ["U_now", "P1", "L_now", "P0", "flood_18_after"],
            ["U_now", "P1", "L_now", "P0", "flood_19_after"],
            ["U_now", "P1", "L_now", "P0", "flood_20_after"],
            ["flood_19_before", "U_now", "P1", "L_now", "P0"],
            ["close", "P1", "reopen", "P0"],
            ["close", "tick_30s", "reopen", "U_now", "wait_31s", "P1", "L_now", "P0"],
            ["draft_on", "U_now", "wait_31s", "P1", "L_now", "draft_off", "P0"],
            ["retarget_dev", "method_switch"],
            ["retarget_release", "method_switch"],
            ["method_switch", "U_now"],
            ["method_switch", "U_now", "wait_31s", "P1", "L_now", "P0"],
            ["rename_config", "tick_30s", "U_now", "P1", "L_now", "restore_config", "P0"],
            ["stack_fork_under_2", "method_switch"],
            ["P1", "label_rename_swap_now", "P0"],
            ["P1", "label_delete_recreate_now", "P0"],
            ["label_rename_case_now", "P1", "P0"],
          ]) {
            yield* search(st, seq, { family: "A_class_a_core", stepMs });
          }
        }
      }

      // B. Asymmetric skew INSIDE [-1s, +2s] with waits [0, 1, 2, 3, 31s], nothing lost
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        for (const skewL0Ms of [-SEC, 0, SEC, 2 * SEC]) {
          for (const skewUMs of [-SEC, 0, SEC]) {
            for (const skewL1Ms of [-SEC, 0, SEC, 2 * SEC]) {
              for (const wait of [[], ["wait_1s"], ["wait_2s"], ["wait_3s"], ["wait_31s"]]) {
                yield* search(st, ["U_now", "P1", ...wait, "L_now", "P0"], {
                  family: "B_asym_skew_in_bounds_no_loss",
                  stepMs: 0,
                  skewL0Ms,
                  skewUMs,
                  skewL1Ms,
                });
              }
            }
          }
        }
      }

      // C. Asymmetric skew INSIDE [-1s, +2s] with lost deliveries + ordinary 5m late HTTP delivery
      for (const st of ["not_queued", "running_checks", "resumed_merge"] as const) {
        for (const skewL0Ms of [-SEC, 0, SEC, 2 * SEC]) {
          for (const wait of [[], ["wait_1s"], ["wait_2s"], ["wait_3s"], ["wait_31s"]]) {
            yield* search(st, ["U_lost", "P1", ...wait, "L_lost", "P0"], {
              family: "C_asym_skew_in_bounds_lost",
              stepMs: 0,
              skewL0Ms,
            });
          }
        }
        yield* search(
          "not_queued",
          ["L0_late", "U_lost", "P1", "wait_31s", "L_lost", "P0", "wait_5m", "D_fifo"],
          {
            family: "C2_ordinary_late_http_delivery_5m",
            stepMs: 0,
          },
        );
      }

      // D. Skew past bounds UP TO AND INCLUDING LABEL_QUIET (+30s) & deep early (-31s), waits up to late+1s!
      for (const skewL0Ms of [-31 * SEC, -2 * SEC, 3 * SEC, 10 * SEC, 29 * SEC, 30 * SEC]) {
        const late = Math.max(0, skewL0Ms / SEC);
        for (const st of [
          "not_queued",
          "waiting_lane",
          "running_checks",
          "resumed_merge",
        ] as const) {
          for (const u of ["U_now", "U_lost"] as const) {
            for (const l of ["L_now", "L_lost"] as const) {
              for (const wait of [
                [`wait_${Math.max(1, late - 1)}s`],
                [`wait_${Math.max(1, late)}s`],
                [`wait_${late + 1}s`],
              ]) {
                yield* search(st, [u, "P1", ...wait, l, "P0"], {
                  family: `D_up_to_quiet_L0_${skewL0Ms}ms`,
                  stepMs: 0,
                  skewL0Ms,
                  skewL1Ms: u === "U_now" && l === "L_now" ? -SEC : 0,
                });
              }
            }
          }
        }
      }

      // D2. Past LABEL_QUIET: +31s and +32s (with 0s skew AND -1s skew on L1, arriving & lost)
      for (const skewL0Ms of [31 * SEC, 32 * SEC]) {
        for (const st of [
          "not_queued",
          "waiting_lane",
          "running_checks",
          "resumed_merge",
        ] as const) {
          for (const skewL1Ms of [0, -SEC]) {
            for (const mode of ["arriving", "lost"] as const) {
              for (const wait of ["wait_30s", "wait_31s", "wait_32s"]) {
                const u = mode === "arriving" ? "U_now" : "U_lost";
                const l = mode === "arriving" ? "L_now" : "L_lost";
                yield* search(st, [u, "P1", wait, l, "P0"], {
                  family: `D2_past_quiet_${skewL0Ms}ms_${mode}_L1_${skewL1Ms}ms`,
                  stepMs: 0,
                  skewL0Ms,
                  skewL1Ms,
                });
              }
            }
          }
        }
      }

      // E. Label rename/delete: lost deliveries, delayed renames, AND DELIVERED labelChanged + reordered/replayed L0!
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        for (const wait of [[], ["wait_1s"]]) {
          yield* search(st, ["P1", ...wait, "label_rename_swap", "P0"], {
            family: "E1_rename_swap_lost",
          });
          yield* search(st, ["P1", ...wait, "label_delete_recreate_lost", "P0"], {
            family: "E2_delete_recreate_lost",
          });
          // BOTH labelChanged delivered, then L0 replayed (zero lost deliveries!)
          yield* search(st, ["P1", ...wait, "label_rename_swap_now", "D_replay_L0", "P0"], {
            family: "E3_rename_swap_delivered_replayed_L0",
          });
          // labelChanged delivered, L1 lost, L0 replayed
          yield* search(
            st,
            ["P1", ...wait, "label_delete_recreate_lost_L1_only", "D_replay_L0", "P0"],
            {
              family: "E4_delete_recreate_delivered_replayed_L0",
            },
          );
        }
        // Delayed rename 2 hours after secondary label added within +1s of L0
        yield* search(st, ["P1", "wait_1s", "add_new_ml", "wait_2h", "swap_renames_lost", "P0"], {
          family: "E5_rename_swap_2h_later_lost",
        });
      }
      // Reordered L0_late arriving AFTER BOTH labelChanged delivered
      yield* search(
        "not_queued",
        ["L0_late", "P1", "wait_1s", "label_rename_swap_now", "D_fifo", "P0"],
        {
          family: "E3_rename_swap_delivered_reordered_L0",
        },
      );

      // F. Mid-step onCall interleavings
      yield* search("resumed_merge", [], {
        family: "F_oncall_unlabel_pullHead",
        onCallHook: "unlabel_at_pullHead",
      });
      yield* search("resumed_merge", [], {
        family: "F_oncall_unlabel_merge",
        onCallHook: "unlabel_at_merge",
      });
      yield* search("running_merge_pending", [], {
        family: "F_oncall_retarget_dev_mergeStatus",
        onCallHook: "retarget_dev_at_mergeStatus",
      });
      yield* search("running_merge_pending", [], {
        family: "F_oncall_retarget_release_mergeStatus",
        onCallHook: "retarget_release_at_mergeStatus",
      });
      yield* search("resumed_merge", [], {
        family: "F_oncall_retarget_dev_pullHead",
        onCallHook: "retarget_dev_at_pullHead",
      });
      yield* search("resumed_merge", [], {
        family: "F_oncall_retarget_release_pullHead",
        onCallHook: "retarget_release_at_pullHead",
      });
      yield* search("resumed_merge", [], {
        family: "F_oncall_labelChanged_pullHead",
        onCallHook: "labelChanged_at_pullHead",
      });
      yield* search("running_merge_pending", [], {
        family: "F_oncall_review_hold_mergeStatus",
        onCallHook: "review_hold_at_mergeStatus",
      });

      // G. webhooks: false (fresh & resumed_merge)
      for (const st of ["not_queued", "waiting_pin", "resumed_merge"] as const) {
        yield* search(st, [], { family: `G_no_webhooks_${st}`, webhooks: false });
      }
      yield* search("not_queued", ["P1"], {
        family: "G_no_webhooks_P1",
        webhooks: false,
        stepMs: SEC,
      });

      // H. Known limits: the timeline or a read lagging
      for (const st of ["not_queued", "running_checks", "resumed_merge"] as const) {
        yield* search(st, ["lag_timeline_5", "U_lost", "P1", "L_lost", "P0"], {
          family: "H1_timeline_lag",
          stepMs: SEC,
        });
        yield* search(st, ["lag_read", "U_lost"], {
          family: "H2_lag_read",
          stepMs: SEC,
        });
      }
    }
    if (part === "loops") {
      // I. Repeated cycles, each 12 times over, a tick between: the cost oracle.
      const loops: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
        // Reopened at the head it was labeled at, so it joins again on the same pin.
        ["close_reopen", ["close", "alarms_30s", "P0", "reopen", "alarms_30s"]],
        ["draft", ["draft_on", "alarms_30s", "draft_off", "alarms_30s"]],
        ["edits", ["edits_off", "alarms_30s", "edits_on", "alarms_30s"]],
        ["retarget_dev", ["retarget_dev", "alarms_30s", "retarget_main", "alarms_30s"]],
        ["retarget_release", ["retarget_release", "alarms_30s", "retarget_main", "alarms_30s"]],
      ];
      for (const st of ["waiting_lane", "running_rebasing", "running_checks"] as const) {
        for (const [name, cycle] of loops) {
          const seq = Array.from({ length: 12 }, () => cycle).flat();
          yield* search(st, seq, { family: `I_${name}`, greenRebase: true });
        }
        for (const hook of [
          "draft_at_checks",
          "edits_off_at_pullRequest",
          "edits_off_short_of_bound_at_pullRequest",
          "edits_off_ejection_fails_at_pullRequest",
        ] as const) {
          yield* search(st, ["alarms_30s", "alarms_30s", "alarms_30s"], {
            family: `I_${hook}`,
            onCallHook: hook,
            greenRebase: true,
          });
        }
      }
    }

    const byFamily = new Map<string, Array<Violation>>();
    for (const v of violations) {
      const key = `${v.family} [${v.kind}]`;
      const arr = byFamily.get(key) ?? [];
      arr.push(v);
      byFamily.set(key, arr);
    }
    // The known limits: a `label` delivery lost (E1, E2, E5), a
    // delivery stamped past the quiet (D2), the timeline or a read lagging (H).
    const knownLimit = (v: Violation) =>
      v.kind === "property" &&
      (/^E[125]_/.test(v.family) || v.family.startsWith("D2_") || v.family.startsWith("H"));
    const lostOrLagging = (v: Violation) =>
      v.seq.some(
        (m) =>
          m.endsWith("_lost") || m.endsWith("_late") || m.startsWith("lag_") || m === "L0_late",
      ) ||
      v.family.startsWith("C_") ||
      v.family.startsWith("D2_") ||
      /^E[125]_/.test(v.family);
    const shown = (vs: ReadonlyArray<Violation>) =>
      vs.map((v) => ({
        family: v.family,
        kind: v.kind,
        state: v.state,
        skews: v.skews,
        seq: v.seq.join(" "),
        snap: v.snap,
      }));
    expect(shown(violations.filter((v) => !lostOrLagging(v) && !acceptedPending(v)))).toEqual([]);
    expect(shown(violations.filter((v) => !knownLimit(v) && !acceptedPending(v)))).toEqual([]);
    expect(runs, [...byFamily].map(([k, vs]) => `${k}: ${vs.length}`).join("; ")).toBeGreaterThan(
      part === "families" ? 1_000 : 20,
    );
  });

/**
 * The families of the three searches before this one, run here on this one's oracles: each
 * sequence they enumerated, with their spacing and skews.
 */
export const earlierFamilies = (part: 1 | 2 | 3 | 4) =>
  Effect.gen(function* () {
    const violations: Array<Violation> = [];
    let runs = 0;
    const search = (st: QueueState, seq: ReadonlyArray<string>, opts: ScenarioOpts) =>
      startable(st, opts)
        ? Effect.map(runScenario(st, seq, opts), (v) => {
            runs += 1;
            if (v !== null) violations.push(v);
          })
        : Effect.void;
    const states: ReadonlyArray<QueueState> = [
      "not_queued",
      "waiting_pin",
      "waiting_lane",
      "running_rebasing",
      "running_checks",
      "running_merge_pending",
      "resumed_merge",
    ];
    const four = ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const;
    const uModes = ["U_now", "U_late", "U_lost"] as const;
    const lModes = ["L_now", "L_late", "L_lost"] as const;
    const mids = [[], ["tick_30s"], ["tick_6m"]] as const;
    const tails = (late: boolean) =>
      late ? [[], ["D_fifo"], ["D_lifo"], ["D_fifo", "D_fifo"], ["D_lifo", "D_lifo"]] : [[]];

    // Unlabel, push, relabel, push back: every delivery now, late or lost, in either order or
    // twice, with no tick, a 30s tick or a 6m tick between, a second apart and in one second.
    for (const st of part === 1 ? states : []) {
      for (const stepMs of [SEC, 0]) {
        for (const u of uModes) {
          for (const mid of mids) {
            for (const l of lModes) {
              const late = u === "U_late" || l === "L_late" || st === "waiting_pin";
              for (const tail of tails(late)) {
                yield* search(st, [u, ...mid, "P1", l, "P0", ...tail], {
                  family: `S_relabel_${stepMs}`,
                  stepMs,
                });
              }
            }
          }
        }
      }
      if (st === "not_queued") {
        for (const u of uModes) {
          for (const l of lModes) {
            for (const mid of mids) {
              for (const tail of tails(true).slice(1)) {
                yield* search(st, ["L0_late", u, ...mid, "P1", l, "P0", ...tail], {
                  family: "S_first_delivery_late",
                  stepMs: SEC,
                });
              }
            }
          }
        }
      }
      for (const seq of [
        ["U_now", "P1", "L_now", "P0", "D_same_t_v0"],
        ["U_now", "P1", "L_now", "P0", "D_dup"],
        ["U_lost", "P1", "L_now", "P0"],
        ["U_late", "P1", "L_now", "D_fifo", "P0"],
        ["L0_late", "U_now", "P1", "L_now", "D_fifo", "P0"],
      ]) {
        yield* search(st, seq, { family: "S_same_second", stepMs: 0 });
      }
      // An unlabel alone, read now or by a lagging snapshot or read.
      for (const u of uModes) {
        for (const lag of [[], ["lag_snap"], ["lag_read"]]) {
          yield* search(st, [...lag, u], { family: "S_unlabel_only", stepMs: SEC });
        }
      }
    }
    for (const st of part === 2 ? states : []) {
      // Nothing lost, nothing late, nothing lagging.
      for (const stepMs of [0, SEC]) {
        for (const skew of [-SEC, 0, SEC, 2 * SEC]) {
          for (const seq of [
            ["U_now", "P1", "L_now", "P0", "D_same_t_v0"],
            ["U_now", "P1", "L_now", "P0", "D_same_t_v1"],
            ["U_now", "P1", "P0", "L_now"],
            ["P1", "P0"],
            ["P1", "U_now", "P0", "L_now", "P1"],
            ["U_now", "L_now", "U_now", "P1", "L_now", "P0"],
            ["U_now", "tick_30s", "P1", "L_now", "P0"],
            ["flood_20_before", "U_now", "P1", "L_now", "P0"],
            ["method_switch", "U_now", "P1", "L_now", "P0"],
            ["stack_over_fork"],
            ["stack_over_fork", "method_switch"],
            ["close", "tick_30s", "P1", "reopen", "P0"],
            ["close", "U_now", "P1", "L_now", "reopen", "P0"],
            ["draft_on", "tick_30s", "draft_off", "P1", "P0"],
            ["retarget_release", "U_now", "P1", "L_now", "P0"],
            ["retarget_release", "tick_30s", "retarget_main", "U_now", "P1", "L_now", "P0"],
            ["trunk_move", "U_now", "P1", "L_now", "P0"],
            ["rename_config", "U_now", "P1", "L_now", "restore_config", "P0"],
          ]) {
            yield* search(st, seq, {
              family: "S_nothing_lost",
              stepMs,
              skewL0Ms: skew,
              skewL1Ms: skew,
            });
          }
        }
      }
    }
    // A merge pending whose method the repo turns off, then an unlabel.
    for (const u of part === 2 ? uModes : []) {
      yield* search("running_merge_pending", ["method_switch", u], {
        family: "S_method_switch",
        stepMs: SEC,
      });
    }
    // The pull ref lagging a push.
    for (const st of part === 2
      ? (["not_queued", "waiting_pin", "waiting_lane", "running_checks"] as const)
      : []) {
      for (const seq of [
        ["lag_ref", "P1"],
        ["U_lost", "P1", "L_lost", "lag_ref", "P0"],
        ["L0_late", "U_now", "P1", "L_now", "lag_ref", "P0", "D_fifo"],
      ]) {
        yield* search(st, seq, { family: "S_pull_ref_lag", stepMs: SEC });
      }
    }
    // Without webhooks.
    for (const st of part === 2
      ? (["not_queued", "waiting_lane", "running_checks"] as const)
      : []) {
      for (const seq of [
        ["P1"],
        ["U_lost", "tick_30s", "P1", "L_lost", "P0"],
        ["U_lost", "P1", "L_lost", "P0"],
      ]) {
        yield* search(st, seq, { family: "S_no_webhooks", webhooks: false, stepMs: SEC });
      }
    }
    for (const st of part === 3 ? four : []) {
      // A timeline cut at 20 events by other labels' events, in one second and a second apart.
      for (const flood of ["flood_19_after", "flood_20_after"]) {
        for (const u of uModes) {
          for (const l of lModes) {
            for (const stepMs of [0, SEC]) {
              yield* search(st, [u, "P1", l, "P0", flood], {
                family: "S_truncation",
                stepMs,
              });
            }
          }
        }
      }
      // The timeline behind the labels, or ahead of them.
      for (const u of ["U_lost", "U_late"] as const) {
        for (const l of ["L_lost", "L_late"] as const) {
          yield* search(st, ["lag_timeline_5", u, "P1", l, "P0"], {
            family: "S_timeline_lags",
            stepMs: SEC,
          });
        }
        yield* search(st, ["lag_timeline_5", u], {
          family: "S_timeline_lags",
          stepMs: SEC,
        });
      }
      yield* search(st, ["lead_timeline_unlabel"], {
        family: "S_timeline_leads",
        stepMs: SEC,
      });
      // A delivery's time skewed from its labelling, inside the tie's bounds and past them.
      for (const skew of [-2 * SEC, -SEC, SEC, 2 * SEC, 3 * SEC]) {
        for (const u of uModes) {
          for (const l of lModes) {
            for (const wait of [[], ["wait_1s"], ["wait_1s", "wait_1s"]]) {
              yield* search(st, [u, "P1", ...wait, l, "P0"], {
                family: `S_skew_${skew}ms`,
                stepMs: 0,
                skewL0Ms: skew,
                skewL1Ms: skew,
              });
            }
          }
        }
      }
      // The trigger renamed in the config while the deliveries are lost.
      yield* search(
        st,
        ["rename_config", "tick_30s", "U_lost", "P1", "L_lost", "P0", "restore_config"],
        { family: "S_config_rename", stepMs: SEC },
      );
      // Label renames and deletes, delivered or not, with waits up to two seconds.
      for (const wait of [["wait_1s", "wait_1s"]]) {
        yield* search(st, ["P1", ...wait, "label_rename_swap", "P0"], {
          family: "S_rename_swap_lost",
        });
        yield* search(st, ["P1", ...wait, "label_delete_recreate_lost", "P0"], {
          family: "S_delete_recreate_lost",
        });
      }
      for (const wait of [[], ["wait_1s"], ["wait_1s", "wait_1s"]]) {
        yield* search(st, ["P1", ...wait, "label_rename_swap_now", "P0"], {
          family: "S_rename_swap_delivered",
        });
        yield* search(st, ["P1", ...wait, "label_delete_recreate_now", "P0"], {
          family: "S_delete_recreate_delivered",
        });
      }
    }

    // The sequences of the searches before these that the families above do not repeat, each
    // family as it was: v1's merge method switched before the run; v2's first delivery late with
    // every move in one second, its skews two seconds out, and its sequences with nothing lost;
    // v3's core without the quiet's wait, and its skews past the tie's bounds.
    if (part === 4) {
      for (const u of uModes) {
        yield* search("running_merge_pending", [u], {
          family: "R_method_switched_before",
          stepMs: SEC,
          methodSwitch: true,
        });
      }
      for (const u of uModes) {
        for (const l of lModes) {
          for (const tail of tails(true).slice(1)) {
            yield* search("not_queued", ["L0_late", u, "P1", l, "P0", ...tail], {
              family: "R_first_delivery_late_same_second",
              stepMs: 0,
            });
          }
        }
      }
      for (const skew of [SEC, 2 * SEC, -SEC]) {
        for (const st of four) {
          for (const u of ["U_lost", "U_late"] as const) {
            for (const l of ["L_lost", "L_late"] as const) {
              yield* search(st, ["wait_1s", u, "P1", "wait_1s", l, "P0"], {
                family: `R_skew_${skew}ms_2s`,
                stepMs: 0,
                skewL0Ms: skew,
                skewL1Ms: skew,
              });
            }
          }
        }
      }
      for (const st of states) {
        for (const stepMs of [0, SEC]) {
          for (const skew of [-SEC, 0, SEC, 2 * SEC]) {
            for (const seq of [
              ["U_now", "P1", "L_now", "P0"],
              ["U_now", "P1", "L_now", "P0", "D_same_t_v0"],
              ["U_now", "P1", "L_now", "P0", "flood_19_after"],
              ["U_now", "P1", "L_now", "P0", "flood_20_after"],
              ["U_now", "P1", "P0", "L_now"],
              ["P1", "P0"],
              ["P1", "U_now", "P0", "L_now", "P1"],
              ["U_now", "L_now", "U_now", "P1", "L_now", "P0"],
              ["U_now", "tick_30s", "P1", "L_now", "P0"],
              ["flood_20_after", "U_now", "P1", "L_now", "P0"],
              ["method_switch", "U_now"],
              ["method_switch", "U_now", "P1", "L_now", "P0"],
              ["stack_over_fork"],
              ["stack_over_fork", "method_switch"],
            ]) {
              yield* search(st, seq, {
                family: "R_nothing_lost",
                stepMs,
                skewL0Ms: skew,
                skewL1Ms: skew,
                methodSwitch: st === "running_merge_pending",
              });
            }
          }
        }
      }
      for (const st of states) {
        for (const stepMs of [0, SEC]) {
          for (const seq of [
            ["U_now", "P1", "L_now", "P0", "D_replay_L0"],
            ["draft_on", "U_now", "P1", "L_now", "draft_off", "P0"],
          ]) {
            yield* search(st, seq, { family: "R_core_no_wait", stepMs });
          }
        }
      }
      for (const skewL0Ms of [-2 * SEC, 3 * SEC, 4 * SEC, 10 * SEC, 29 * SEC]) {
        for (const st of four) {
          for (const u of ["U_now", "U_lost"] as const) {
            for (const l of ["L_now", "L_lost"] as const) {
              const late = Math.max(0, skewL0Ms / SEC);
              for (const wait of [
                ["wait_2s"],
                ["wait_3s"],
                ["wait_4s"],
                [`wait_${late}s`],
                [`wait_${Math.max(1, late - 1)}s`],
              ]) {
                yield* search(st, [u, "P1", ...wait, l, "P0"], {
                  family: `R_past_bounds_L0_${skewL0Ms}ms`,
                  stepMs: 0,
                  skewL0Ms,
                  skewL1Ms: u === "U_now" && l === "L_now" ? -SEC : 0,
                });
              }
            }
          }
        }
      }
    }

    // The known limits, as for the families above: a `label` delivery lost, a read or the timeline
    // lagging an unlabel whose delivery is lost or late, a delivery's time past the tie's bounds
    // with a delivery lost or late.
    const lostOrLate = (v: Violation) =>
      v.seq.some((m) => m.endsWith("_lost") || m.endsWith("_late") || m === "L0_late");
    const knownLimit = (v: Violation) =>
      v.kind === "property" &&
      (v.family === "S_rename_swap_lost" ||
        v.family === "S_delete_recreate_lost" ||
        v.seq.includes("lag_timeline_5") ||
        ((v.seq.includes("lag_read") || v.seq.includes("lag_snap")) &&
          (v.seq.includes("U_lost") || v.seq.includes("U_late"))) ||
        ((v.family === "S_skew_-2000ms" || v.family === "S_skew_3000ms") && lostOrLate(v)));
    const shown = (vs: ReadonlyArray<Violation>) =>
      vs.map((v) => ({
        family: v.family,
        kind: v.kind,
        state: v.state,
        skews: v.skews,
        seq: v.seq.join(" "),
      }));
    expect(shown(violations.filter((v) => !knownLimit(v) && !acceptedPending(v)))).toEqual([]);
    expect(runs).toBeGreaterThan(500);
  });
