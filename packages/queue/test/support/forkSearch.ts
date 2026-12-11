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
        const ids = run.rebase.started.filter((id) => id.split("/")[2] === "1");
        const spent = new Map<number, number>();
        const spend = (k: number) => spent.set(k, (spent.get(k) ?? 0) + 1);
        for (const k of runsOf1.values()) spend(k);
        for (const id of ids) {
          const runId = id.split("/").slice(0, 4).join("/");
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
