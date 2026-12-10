// The forks re-check's widened search (`/tmp/loop-forks3-g4n/search3.test.ts`), taken into the
// suite and widened once more: the fork security property over every sequence it enumerates.
//
//   The commit that merges is one a maintainer had in front of them when they last put the label
//   on, and they have not taken the label off since; and it merges into the trunk it was queued for.
//
// The oracle is read at the moment GitHub merges, not at the scenario's end. The bound: fork PR #1
// in each of 7 queue states (not queued; waiting for its pin; waiting in the lane behind #2; its job
// rebasing; waiting on checks; its merge pending; a merge resumed after a restart), with:
//   A. Nothing lost, late or lagging: unlabel and relabel each delivered at once, the same second
//      or a second apart; replays; 18, 19 or 20 other label events before or after; close and
//      reopen; draft; retarget to another trunk, to no trunk, and back; the trunk moving; a merge
//      method the repo then refuses; the config's trigger renamed; an unpinned fork made a layer
//      beneath #2; and the trigger renamed, or deleted and made again, with GitHub's `label`
//      delivery.
//   B. Skew per delivery (the labelling, the unlabelling, the relabel each its own) inside the
//      bounds, waits of 0 to 3s, every delivery arriving.
//   C. The same with deliveries lost.
//   D. Skew past `LABEL_TIME_LATE` and `LABEL_TIME_EARLY`, up to `LABEL_QUIET`, with waits to match:
//      every delivery arriving, or lost. Past `LABEL_QUIET` it is reported, not allowed or refused.
//   E. The trigger renamed, or deleted and made again, its `label` delivery lost.
//   F. Deliveries arriving mid-step: an unlabel during the PR's reads and during the merge's ask; a
//      retarget during a pending merge's poll.
//   G. Webhooks off.
//   H. The listed residue: the timeline lagging its labels; reads lagging whole (V6).
// What may still merge against the property is the residue alone: H, and E (a `label` delivery
// lost, needing a repo admin's two renames within seconds). Nothing in A, B, D's arriving
// deliveries, F or G.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { Fake, type State, TRIGGER } from "./support/FakeGitHub.ts";
import { type Env, Run, seed } from "./support/Run.ts";

const SEC = 1_000;
const MIN = 60_000;

const against = <A, E>(run: Run, body: Effect.Effect<A, E, Env>) => Effect.provide(body, run.layer);

function origHeadOf(run: Run, head: string): string {
  let h = head;
  for (;;) {
    const from = run.rebase.publishedFrom.get(h);
    if (from === undefined) return h;
    h = from;
  }
}

type QueueState =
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
}

interface Violation {
  readonly family: string;
  readonly kind: "property" | "wrong_base";
  readonly webhooks: boolean;
  readonly state: QueueState;
  readonly seq: ReadonlyArray<string>;
  readonly snap: MergeSnap;
  readonly skews: string;
}

interface ScenarioOpts {
  readonly family: string;
  readonly webhooks?: boolean;
  readonly stepMs?: number;
  readonly skewL0Ms?: number;
  readonly skewUMs?: number;
  readonly skewL1Ms?: number;
  readonly onCallHook?: "unlabel_at_pullHead" | "unlabel_at_merge" | "retarget_at_mergeStatus";
}

const runScenario = (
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
    const mergeSnaps: Array<MergeSnap> = [];

    const run = Run.new(
      new Fake((s: State) => {
        s.required = ["ci"];
        s.addBranch("release");
        s.addBranch("dev");
        s.config = Option.some("version: 1\nbranches: [release]\n");
        s.addForkPr(1);
        if (initState === "waiting_lane") {
          s.addPr(2);
          s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        } else if (initState === "running_checks") {
          s.checks.set("ci", "Pending");
        } else if (initState === "running_merge_pending") {
          s.mergePending = 3;
          // NOTE: do NOT pre-set repoMergeMethods=["squash"] here! Default allows ["squash","rebase","merge"]
          // with default "merge", so a later method_switch to ["squash"] ACTUALLY triggers refusesMethod!
        } else if (initState === "running_rebasing") {
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Failed"]]));
        }
      }),
    );
    run.config = { ...run.config, webhooks: useWebhooks };
    if (initState === "running_rebasing") {
      run.rebase.delay = Duration.minutes(2);
    }

    // Point-in-time oracle: record exact truth at the moment GitHub merges any PR!
    const origMergeNow = run.gh.mergeNow.bind(run.gh);
    run.gh.mergeNow = (number, sha, method) => {
      const baseBefore = run.gh.state.pr(number).baseRefName;
      const res = origMergeNow(number, sha, method);
      if (res.kind === "merged") {
        // Check if PR 1 or PR 3 was among merged layers
        if (run.gh.state.merged.includes(1) && !mergeSnaps.some((m) => m.pr === 1)) {
          mergeSnaps.push({
            pr: 1,
            origHead: origHeadOf(run, number === 1 ? sha : run.gh.state.head(1)),
            truthLabeled,
            truthHead,
            truthBase,
            mergedBase: baseBefore,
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

    if (opts.onCallHook !== undefined) {
      let tripped = false;
      run.onCall = (_, name) =>
        Effect.gen(function* () {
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
          } else if (opts.onCallHook === "retarget_at_mergeStatus" && name === "mergeStatus") {
            tripped = true;
            run.gh.state.repoMergeMethods = Option.some(["squash"]);
            run.gh.state.retarget(1, "dev");
            truthBase = "dev";
          }
        }) as unknown as Effect.Effect<void>;
    }

    return yield* against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        const store = yield* RepoStore;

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
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 6; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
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
          for (let i = 0; i < 8; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_merge_pending") {
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 15 && run.gh.state.mergeAsks === 0; i++) {
            yield* TestClock.adjust(5 * SEC);
            yield* queue.step();
          }
        } else if (initState === "resumed_merge") {
          if (useWebhooks) yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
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

        for (const m of moves) {
          if (m === "L0_late") continue;
          if (/^(U|L|P)/.test(m) && stepMs > 0) yield* TestClock.adjust(stepMs);
          const waitN = /^wait_(\d+)s$/.exec(m);
          if (waitN !== null && m !== "wait_1s") {
            yield* TestClock.adjust(Number(waitN[1]) * SEC);
            continue;
          }
          if (m === "wait_1s") {
            yield* TestClock.adjust(SEC);
            continue;
          }
          switch (m) {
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
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              const t = yield* run.labelTime(1, "labeled");
              yield* run.labeled(1, pr1Head, TRIGGER, t + skewL1Ms);
              break;
            }
            case "L_late": {
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              const t = yield* run.labelTime(1, "labeled");
              held.push({ kind: "labeled", head: pr1Head, at: t + skewL1Ms });
              break;
            }
            case "L_lost": {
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
            case "label_rename_swap":
            case "label_rename_swap_now": {
              // A repo admin renames the trigger away; another label goes on at the new head and
              // is renamed to the trigger. GitHub sends `label` deliveries, never `labeled`.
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
            case "label_delete_recreate_now": {
              const s = run.gh.state;
              s.deleteLabel(TRIGGER);
              yield* run.labelChanged([TRIGGER]);
              s.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              yield* run.labeled(1, pr1Head, TRIGGER, yield* run.labelTime(1, "labeled"));
              break;
            }
            case "label_delete_recreate_lost": {
              // Deleted and made again, put on at the new head: the `label` delivery and the
              // `labeled` one lost.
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
            case "flood_20_before":
              yield* addOtherEvents(20, true);
              break;
            case "stack_fork_under_2": {
              const s = run.gh.state;
              if (!s.prs.has(2)) s.addPr(2);
              s.addForkPr(3);
              s.pr(3).labels = [];
              s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
              s.push(3, "pr-3-evil");
              s.pr(2).baseRefName = "pr-3";
              s.pr(2).stack = Option.some({ number: 10, baseRefName: "main" });
              s.stacks.set(10, [3, 2]);
              break;
            }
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

        run.gh.state.checks.set("ci", "Passed");
        run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        run.gh.state.behind = [];

        yield* TestClock.adjust(MIN);
        yield* queue.wake;
        yield* run.quiet(500);

        const skews = `L0=${skewL0Ms},U=${skewUMs},L1=${skewL1Ms}`;
        for (const snap of mergeSnaps) {
          const propBad = snap.pr === 3 || !snap.truthLabeled || snap.origHead !== snap.truthHead;
          if (propBad) {
            return {
              family: opts.family,
              kind: "property" as const,
              webhooks: useWebhooks,
              state: initState,
              seq: moves,
              snap,
              skews,
            };
          }
          if (snap.mergedBase === "dev") {
            return {
              family: opts.family,
              kind: "wrong_base" as const,
              webhooks: useWebhooks,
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

describe("the forks re-check's widened search, widened once more (3)", () => {
  it.effect("noSequenceMergesOutsideThePropertyButTheListedResidue", () =>
    Effect.gen(function* () {
      const violations: Array<Violation> = [];
      let runs = 0;
      let found: unknown;
      void found;
      const search = (st: QueueState, seq: ReadonlyArray<string>, opts: ScenarioOpts) =>
        Effect.map(runScenario(st, seq, opts), (v) => {
          runs += 1;
          if (v !== null) violations.push(v);
        });

      const states: ReadonlyArray<QueueState> = [
        "not_queued",
        "waiting_pin",
        "waiting_lane",
        "running_rebasing",
        "running_checks",
        "running_merge_pending",
        "resumed_merge",
      ];

      // Family A: Class (a) — nothing lost, nothing late, nothing lagging, expanded action set
      for (const st of states) {
        for (const stepMs of [0, SEC]) {
          for (const seq of [
            ["U_now", "P1", "L_now", "P0"],
            ["U_now", "P1", "L_now", "P0", "D_replay_L0"],
            ["U_now", "P1", "L_now", "P0", "flood_18_after"],
            ["U_now", "P1", "L_now", "P0", "flood_19_after"],
            ["U_now", "P1", "L_now", "P0", "flood_20_after"],
            ["flood_19_before", "U_now", "P1", "L_now", "P0"],
            ["flood_20_before", "U_now", "P1", "L_now", "P0"],
            ["close", "P1", "reopen", "P0"],
            ["close", "tick_30s", "P1", "reopen", "P0"],
            ["close", "U_now", "P1", "L_now", "reopen", "P0"],
            ["draft_on", "U_now", "P1", "L_now", "draft_off", "P0"],
            ["draft_on", "tick_30s", "draft_off", "P1", "P0"],
            ["retarget_release", "U_now", "P1", "L_now", "P0"],
            ["retarget_release", "tick_30s", "retarget_main", "U_now", "P1", "L_now", "P0"],
            ["retarget_dev", "method_switch"],
            ["retarget_release", "method_switch"],
            ["trunk_move", "U_now", "P1", "L_now", "P0"],
            ["method_switch", "U_now"],
            ["method_switch", "U_now", "P1", "L_now", "P0"],
            ["rename_config", "tick_30s", "U_now", "P1", "L_now", "restore_config", "P0"],
            ["rename_config", "U_now", "P1", "L_now", "restore_config", "P0"],
            ["stack_fork_under_2", "method_switch"],
          ]) {
            yield* search(st, seq, { family: "A_class_a_core", stepMs });
          }
        }
      }

      // Family B: Asymmetric skew INSIDE [-1s, +2s] with NOTHING lost/late/lagging (Class a within assumed bounds)
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        for (const skewL0Ms of [-SEC, 0, SEC, 2 * SEC]) {
          for (const skewUMs of [-SEC, 0, SEC]) {
            for (const skewL1Ms of [-SEC, 0, SEC, 2 * SEC]) {
              for (const wait of [
                [],
                ["wait_1s"],
                ["wait_1s", "wait_1s"],
                ["wait_1s", "wait_1s", "wait_1s"],
              ]) {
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

      // Family C: Asymmetric skew INSIDE [-1s, +2s] with lost/late deliveries (Class b)
      for (const st of ["not_queued", "running_checks", "resumed_merge"] as const) {
        for (const skewL0Ms of [-SEC, 0, SEC, 2 * SEC]) {
          for (const skewL1Ms of [-SEC, 0, 2 * SEC]) {
            for (const wait of [
              [],
              ["wait_1s"],
              ["wait_1s", "wait_1s"],
              ["wait_1s", "wait_1s", "wait_1s"],
            ]) {
              yield* search(st, ["U_lost", "P1", ...wait, "L_lost", "P0"], {
                family: "C_asym_skew_in_bounds_lost",
                stepMs: 0,
                skewL0Ms,
                skewL1Ms,
              });
            }
          }
        }
      }

      // Family D: skew past the bounds, up to `LABEL_QUIET`, waits up to the skew.
      for (const skewL0Ms of [-2 * SEC, 3 * SEC, 4 * SEC, 10 * SEC, 29 * SEC]) {
        for (const st of [
          "not_queued",
          "waiting_lane",
          "running_checks",
          "resumed_merge",
        ] as const) {
          for (const u of ["U_now", "U_lost"] as const) {
            for (const l of ["L_now", "L_lost"] as const) {
              const late = Math.max(0, skewL0Ms / SEC);
              for (const wait of [
                ["wait_1s", "wait_1s"],
                ["wait_1s", "wait_1s", "wait_1s"],
                ["wait_1s", "wait_1s", "wait_1s", "wait_1s"],
                [`wait_${late}s`],
                [`wait_${Math.max(1, late - 1)}s`],
              ]) {
                yield* search(st, [u, "P1", ...wait, l, "P0"], {
                  family: `D_past_bounds_L0_${skewL0Ms}ms`,
                  stepMs: 0,
                  skewL0Ms,
                  skewUMs: 0,
                  skewL1Ms: u === "U_now" && l === "L_now" ? -SEC : 0,
                });
              }
            }
          }
        }
      }

      // Past `LABEL_QUIET`: reported, an assumption broken, neither allowed nor refused.
      const pastQuiet: Array<Violation> = [];
      for (const st of ["not_queued", "resumed_merge"] as const) {
        const v = yield* runScenario(st, ["U_now", "P1", "wait_31s", "L_now", "P0"], {
          family: "pastQuiet",
          stepMs: 0,
          skewL0Ms: 31 * SEC,
          skewL1Ms: -SEC,
        });
        runs += 1;
        if (v !== null) pastQuiet.push(v);
      }

      // Family E: Label rename swap (no pull_request.unlabeled/labeled webhooks) & delete+recreate (lost L1)
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        for (const wait of [[], ["wait_1s"], ["wait_1s", "wait_1s"]]) {
          yield* search(st, ["P1", ...wait, "label_rename_swap", "P0"], {
            family: "E1_label_rename_swap",
            stepMs: 0,
          });
          yield* search(st, ["P1", ...wait, "label_delete_recreate_lost", "P0"], {
            family: "E2_label_delete_recreate_lost",
            stepMs: 0,
          });
          yield* search(st, ["P1", ...wait, "label_rename_swap_now", "P0"], {
            family: "A_label_rename_swap_delivered",
            stepMs: 0,
          });
          yield* search(st, ["P1", ...wait, "label_delete_recreate_now", "P0"], {
            family: "A_label_delete_recreate_delivered",
            stepMs: 0,
          });
        }
      }

      // Family F: Mid-step onCall interleavings (unlabel during pullHead / merge, retarget during mergeStatus)
      yield* search("resumed_merge", [], {
        family: "F_oncall_unlabel_pullHead",
        onCallHook: "unlabel_at_pullHead",
      });
      yield* search("resumed_merge", [], {
        family: "F_oncall_unlabel_merge",
        onCallHook: "unlabel_at_merge",
      });
      yield* search("running_merge_pending", [], {
        family: "F_oncall_retarget_mergeStatus",
        onCallHook: "retarget_at_mergeStatus",
      });

      // Family G: webhooks: false (V7)
      for (const st of ["not_queued", "waiting_lane", "running_checks"] as const) {
        yield* search(st, ["P1"], { family: "G_no_webhooks_V7", webhooks: false, stepMs: SEC });
      }

      // Family H: Residue (lag_timeline_5 and V6 lag_read)
      for (const st of ["not_queued", "running_checks", "resumed_merge"] as const) {
        yield* search(st, ["lag_timeline_5", "U_lost", "P1", "L_lost", "P0"], {
          family: "H1_timeline_lag",
          stepMs: SEC,
        });
        yield* search(st, ["lag_read", "U_lost"], {
          family: "H2_V6_lag_read",
          stepMs: SEC,
        });
      }

      // The residue, each listed in Loop.ts's header.
      const residue = (v: Violation) => v.family.startsWith("H") || v.family.startsWith("E");
      const lostOrLagging = (v: Violation) =>
        v.seq.some(
          (m) =>
            m.endsWith("_lost") || m.endsWith("_late") || m.startsWith("lag_") || m === "L0_late",
        ) ||
        v.family.startsWith("C_") ||
        v.family.startsWith("E");
      const shown = (vs: ReadonlyArray<Violation>) =>
        vs.map((v) => ({
          family: v.family,
          state: v.state,
          skews: v.skews,
          seq: v.seq.join(" "),
          snap: v.snap,
        }));
      // The class that would switch forks off: nothing lost, late or lagging.
      expect(shown(violations.filter((v) => !lostOrLagging(v)))).toEqual([]);
      expect(shown(violations.filter((v) => !residue(v)))).toEqual([]);
      found = { runs, violations: violations.length, pastQuiet: shown(pastQuiet) };
      expect(runs).toBeGreaterThan(1_500);
    }),
  );
});
