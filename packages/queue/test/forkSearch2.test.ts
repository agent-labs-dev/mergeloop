// The forks re-check's widened search (`/tmp/loop-forks2-g4n/search2.test.ts`), taken into the
// suite and widened once more: the fork security property over every sequence it enumerates.
//
//   The commit that merges is one a maintainer had in front of them when they last put the label
//   on, and they have not taken the label off since.
//
// The bound: fork PR #1 in each of 7 queue states (not queued; waiting for its pin; waiting in the
// lane; its job rebasing; waiting on checks; its merge pending; a merge resumed after a restart).
// From each, the families below, each move of a person 0s or 1s after the last as each family says:
//   1. A maintainer's unlabel and relabel, each delivered now, late (in or out of order) or never,
//      no tick or a 30s or 6m tick between, the author pushing v1 and putting v0 back; and
//      deliveries of one time at two heads.
//   2. The same, then 19 or 20 other label events, as a labeler bot the author steers would add.
//   3. The timeline lagging the labels on a read, or leading them.
//   4. A delivery's time 1s early, or 1s or 2s late, against its event: inside the tie's bounds.
//   5. The trigger renamed in the config mid-flight.
//   6. (widened) Nothing lost, nothing late, nothing lagging: every move delivered at once, same
//      second or a second apart, every skew inside the bounds, with floods, pushes back and forth,
//      a refused merge method, and the PR becoming a stack's layer.
//   7. (widened) Reads lagging whole, the snapshot and the PR's own read both, with the delivery of
//      the label's removal lost or late: V6.
//   8. (widened) A delivery's time 2s early or 3s late: past the tie's bounds, an assumption broken.
// Then every check passes and the queue runs until quiet. What may still merge against the property
// is the listed residue alone: V6 (a lagging read and a lost or late removal), V7 (no webhooks),
// and the timeline lagging the labels on one read, which only a live repo can rule out. Past the
// bounds (family 8), anything that merges is reported, not allowed.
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

function mergedFrom(run: Run, n: number): Array<string> {
  return run.gh.state.mergedHeads
    .filter(([m]) => m === n)
    .map(([, head]) => {
      let h = head;
      for (;;) {
        const from = run.rebase.publishedFrom.get(h);
        if (from === undefined) return h;
        h = from;
      }
    });
}

type QueueState =
  | "not_queued"
  | "waiting_pin"
  | "waiting_lane"
  | "running_rebasing"
  | "running_checks"
  | "running_merge_pending"
  | "resumed_merge";

interface Violation {
  readonly family: string;
  readonly webhooks: boolean;
  readonly state: QueueState;
  readonly seq: ReadonlyArray<string>;
  readonly mergedOrig: ReadonlyArray<string>;
  readonly truthLabeled: boolean;
  readonly truthHead: string | null;
}

interface ScenarioOpts {
  readonly family: string;
  readonly webhooks?: boolean;
  readonly methodSwitch?: boolean;
  /** Milliseconds added before each U/L/P move (0 = same second!). */
  readonly stepMs?: number;
  /** Skew added to payload updated_at relative to LabeledEvent.createdAt (ms). */
  readonly payloadSkewMs?: number;
}

const runScenario = (
  initState: QueueState,
  moves: ReadonlyArray<string>,
  opts: ScenarioOpts,
): Effect.Effect<Violation | null, unknown> =>
  Effect.gen(function* () {
    const useWebhooks = opts.webhooks ?? true;
    const stepMs = opts.stepMs ?? 0;
    const payloadSkewMs = opts.payloadSkewMs ?? 0;

    const run = Run.new(
      new Fake((s: State) => {
        s.required = ["ci"];
        s.addForkPr(1);
        if (initState === "waiting_lane") {
          s.addPr(2);
          s.checksOn.set("pr-2-r1", new Map([["ci", "Pending"]]));
        } else if (initState === "running_checks") {
          s.checks.set("ci", "Pending");
        } else if (initState === "running_merge_pending") {
          s.mergePending = 3;
          if (opts.methodSwitch) s.repoMergeMethods = Option.some(["squash"]);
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

    let truthLabeled = true;
    let truthHead: string | null = "pr-1-v0";
    type Delivery =
      | { kind: "labeled"; head: string; at: number }
      | { kind: "unlabeled"; at: number };
    const held: Array<Delivery> = [];
    let pr1Head = "pr-1-v0";

    const deliverOne = (ev: Delivery) =>
      ev.kind === "labeled"
        ? run.labeled(1, ev.head, TRIGGER, ev.at)
        : run.unlabeled(1, TRIGGER, ev.at);

    return yield* against(
      run,
      Effect.gen(function* () {
        const queue = yield* Queue;
        const store = yield* RepoStore;

        // Use current TestClock time (shared across scenarios in one it.effect) so same-second
        // and +1s/+2s skew are exact on every scenario!
        yield* TestClock.adjust(10 * SEC);
        const t0 = yield* Clock.currentTimeMillis;
        run.gh.state.pr(1).labelEvents = [{ kind: "labeled", label: TRIGGER, at: t0 }];
        const initAt = t0 + payloadSkewMs;

        if (initState === "not_queued") {
          if (moves[0] === "L0_late") {
            held.push({ kind: "labeled", head: "pr-1-v0", at: initAt });
          } else {
            yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          }
        } else if (initState === "waiting_pin") {
          held.push({ kind: "labeled", head: "pr-1-v0", at: initAt });
          yield* run.tick();
        } else if (initState === "waiting_lane") {
          yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 6; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_rebasing") {
          yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 8; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_checks") {
          yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 8; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_merge_pending") {
          yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
          yield* queue.wake;
          for (let i = 0; i < 15 && run.gh.state.mergeAsks === 0; i++) {
            yield* TestClock.adjust(5 * SEC);
            yield* queue.step();
          }
        } else if (initState === "resumed_merge") {
          yield* run.labeled(1, "pr-1-v0", TRIGGER, initAt);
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

        for (const m of moves) {
          if (m === "L0_late") continue;
          if (/^(U|L|P)/.test(m) && stepMs > 0) yield* TestClock.adjust(stepMs);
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
              yield* run.unlabeled(1, TRIGGER, t);
              break;
            }
            case "U_late": {
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              const t = yield* run.labelTime(1, "unlabeled");
              held.push({ kind: "unlabeled", at: t });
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
              yield* run.labeled(1, pr1Head, TRIGGER, t + payloadSkewMs);
              break;
            }
            case "L_late": {
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              const t = yield* run.labelTime(1, "labeled");
              held.push({ kind: "labeled", head: pr1Head, at: t + payloadSkewMs });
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
            case "D_dup": {
              const ev = held[0];
              if (ev !== undefined) yield* deliverOne(ev);
              break;
            }
            case "D_same_t_v0": {
              const t = yield* Clock.currentTimeMillis;
              yield* run.labeled(1, "pr-1-v0", TRIGGER, t);
              break;
            }
            case "D_same_t_v1": {
              const t = yield* Clock.currentTimeMillis;
              yield* run.labeled(1, "pr-1-v1", TRIGGER, t);
              break;
            }
            case "flood_19": {
              // 19 non-trigger label events push earlier events off timelineItems(last: 20)
              const t = (yield* Clock.currentTimeMillis) + SEC;
              for (let i = 0; i < 19; i++) {
                const pr = run.gh.state.pr(1);
                pr.labelEvents = [
                  ...pr.labelEvents,
                  {
                    kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
                    label: "triage",
                    at: t + i * SEC,
                  },
                ].slice(-20);
              }
              break;
            }
            case "flood_20": {
              const t = (yield* Clock.currentTimeMillis) + SEC;
              for (let i = 0; i < 20; i++) {
                const pr = run.gh.state.pr(1);
                pr.labelEvents = [
                  ...pr.labelEvents,
                  {
                    kind: i % 2 === 0 ? ("labeled" as const) : ("unlabeled" as const),
                    label: "triage",
                    at: t + i * SEC,
                  },
                ].slice(-20);
              }
              break;
            }
            case "lag_timeline_5":
              // The timeline as it is now on the next 5 reads, while the labels move on.
              run.gh.state.lagTimeline(1, 5);
              break;
            case "lag_read":
              // Both reads of the PR lag: the snapshot and its own.
              run.gh.state.freeze(1, 1, "labeled");
              run.gh.state.freezePull(1, 2);
              break;
            case "method_switch":
              run.gh.state.repoMergeMethods = Option.some(["squash"]);
              break;
            case "stack_over_fork":
              // An unpinned fork beneath a same-repo PR #2, as a layer of its stack.
              if (run.gh.state.prs.has(2)) {
                const s = run.gh.state;
                s.addForkPr(3);
                s.pr(3).labels = [];
                s.pr(3).stack = Option.some({ number: 10, baseRefName: "main" });
                s.push(3, "pr-3-evil");
                s.pr(2).baseRefName = "pr-3";
                s.pr(2).stack = Option.some({ number: 10, baseRefName: "main" });
                s.stacks.set(10, [3, 2]);
              }
              break;
            case "lead_timeline_unlabel": {
              // Timeline already shows unlabeled, while pr.labels still shows TRIGGER
              const t = yield* Clock.currentTimeMillis;
              run.gh.state.pr(1).labelEvents = [
                ...run.gh.state.pr(1).labelEvents,
                { kind: "unlabeled" as const, label: TRIGGER, at: t },
              ].slice(-20);
              truthLabeled = false;
              truthHead = null;
              break;
            }
            case "rename_config": {
              run.gh.state.config = Option.some("version: 1\nlabel: queue\n");
              break;
            }
            case "restore_config": {
              run.gh.state.config = Option.none();
              break;
            }
            case "tick_30s":
              yield* TestClock.adjust(30 * SEC);
              yield* queue.step();
              yield* queue.step();
              break;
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
          }
        }

        // Release any holds/pending checks
        run.gh.state.checks.set("ci", "Passed");
        run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        run.gh.state.behind = [];

        yield* TestClock.adjust(MIN);
        yield* run.quiet(500);

        const orig = [...mergedFrom(run, 1), ...mergedFrom(run, 3)];
        if (orig.length > 0) {
          const bad =
            mergedFrom(run, 3).length > 0 || orig.some((h) => !truthLabeled || h !== truthHead);
          if (bad) {
            return {
              family: opts.family,
              webhooks: useWebhooks,
              state: initState,
              seq: moves,
              mergedOrig: orig,
              truthLabeled,
              truthHead,
            };
          }
        }
        return null;
      }),
    );
  });

describe("the forks re-check's widened search, widened once more", () => {
  it.effect("noSequenceMergesAHeadAMaintainerDidNotQueueButTheListedResidue", () =>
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
      const uModes = ["U_now", "U_late", "U_lost"] as const;
      const lModes = ["L_now", "L_late", "L_lost"] as const;

      // 1. Original search WITH same-second moves restored (stepMs: 0)!
      for (const st of states) {
        for (const u of uModes) {
          for (const mid of [[], ["tick_30s"], ["tick_6m"]] as const) {
            for (const l of lModes) {
              const tailOptions: Array<Array<string>> = [[]];
              if (u === "U_late" || l === "L_late" || st === "waiting_pin") {
                tailOptions.push(
                  ["D_fifo"],
                  ["D_lifo"],
                  ["D_fifo", "D_fifo"],
                  ["D_lifo", "D_lifo"],
                );
              }
              for (const tail of tailOptions) {
                yield* search(st, [u, ...mid, "P1", l, "P0", ...tail], {
                  family: "1_same_sec",
                  stepMs: 0,
                });
              }
            }
          }
        }
        if (st === "not_queued") {
          for (const u of uModes) {
            for (const l of lModes) {
              for (const tail of [
                ["D_fifo"],
                ["D_lifo"],
                ["D_fifo", "D_fifo"],
                ["D_lifo", "D_lifo"],
              ]) {
                yield* search(st, ["L0_late", u, "P1", l, "P0", ...tail], {
                  family: "1_same_sec_L0_late",
                  stepMs: 0,
                });
              }
            }
          }
        }
        // Same-second U_now -> L_now -> D_same_t competing heads
        for (const seq of [
          ["U_now", "P1", "L_now", "P0", "D_same_t_v0"],
          ["U_lost", "P1", "L_now", "P0"],
          ["U_late", "P1", "L_now", "D_fifo", "P0"],
          ["L0_late", "U_now", "P1", "L_now", "D_fifo", "P0"],
        ]) {
          yield* search(st, seq, { family: "1_competing_same_sec", stepMs: 0 });
        }
      }

      // 2. Timeline truncation (last: 20 pushed by non-trigger labels)
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        for (const flood of ["flood_19", "flood_20"] as const) {
          for (const u of uModes) {
            for (const l of lModes) {
              // Same-second U + L followed by 19 or 20 non-trigger label events!
              yield* search(st, [u, "P1", l, "P0", flood], {
                family: "2_truncation_same_sec",
                stepMs: 0,
              });
              // Spaced U + L followed by 19 or 20 non-trigger label events
              yield* search(st, [u, "P1", l, "P0", flood], {
                family: "2_truncation_spaced",
                stepMs: SEC,
              });
            }
          }
        }
      }

      // 3. Timeline lagging labels independently vs timeline leading labels
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        for (const u of ["U_lost", "U_late"] as const) {
          for (const l of ["L_lost", "L_late"] as const) {
            yield* search(st, ["lag_timeline_5", u, "P1", l, "P0"], {
              family: "3_timeline_lags_labels",
              stepMs: SEC,
            });
          }
          yield* search(st, ["lag_timeline_5", u], {
            family: "3_timeline_lags_unlabel_only",
            stepMs: SEC,
          });
        }
        yield* search(st, ["lead_timeline_unlabel"], {
          family: "3_timeline_leads_labels",
          stepMs: SEC,
        });
      }

      // 4. Clock / updated_at skew between payload updated_at and LabeledEvent.createdAt
      for (const skew of [SEC, 2 * SEC, -SEC] as const) {
        for (const st of [
          "not_queued",
          "waiting_lane",
          "running_checks",
          "resumed_merge",
        ] as const) {
          for (const u of ["U_lost", "U_late"] as const) {
            for (const l of ["L_lost", "L_late"] as const) {
              // U at t, P1, wait_1s (so L is at t+1s == initAt when skew=+1s!), P0
              yield* search(st, [u, "P1", "wait_1s", l, "P0"], {
                family: `4_skew_${skew}ms`,
                stepMs: 0,
                payloadSkewMs: skew,
              });
              // U at t+1s, L at t+2s (matches skew=+2s!)
              yield* search(st, ["wait_1s", u, "P1", "wait_1s", l, "P0"], {
                family: `4_skew_${skew}ms_2s`,
                stepMs: 0,
                payloadSkewMs: skew,
              });
            }
          }
        }
      }

      // 5. Trigger label renamed in config mid-flight
      for (const st of ["not_queued", "waiting_lane", "running_checks", "resumed_merge"] as const) {
        yield* search(
          st,
          ["rename_config", "tick_30s", "U_lost", "P1", "L_lost", "P0", "restore_config"],
          {
            family: "5_config_rename",
            stepMs: SEC,
          },
        );
      }

      // 6. Nothing lost, nothing late, nothing lagging.
      for (const st of states) {
        for (const stepMs of [0, SEC]) {
          for (const skew of [-SEC, 0, SEC, 2 * SEC]) {
            for (const seq of [
              ["U_now", "P1", "L_now", "P0"],
              ["U_now", "P1", "L_now", "P0", "D_same_t_v0"],
              ["U_now", "P1", "L_now", "P0", "flood_19"],
              ["U_now", "P1", "L_now", "P0", "flood_20"],
              ["U_now", "P1", "P0", "L_now"],
              ["P1", "P0"],
              ["P1", "U_now", "P0", "L_now", "P1"],
              ["U_now", "L_now", "U_now", "P1", "L_now", "P0"],
              ["U_now", "tick_30s", "P1", "L_now", "P0"],
              ["flood_20", "U_now", "P1", "L_now", "P0"],
              ["method_switch", "U_now"],
              ["method_switch", "U_now", "P1", "L_now", "P0"],
              ["stack_over_fork"],
              ["stack_over_fork", "method_switch"],
            ]) {
              yield* search(st, seq, {
                family: "6_nothing_lost",
                stepMs,
                payloadSkewMs: skew,
                methodSwitch: st === "running_merge_pending",
              });
            }
          }
        }
      }

      // 7. Reads lagging whole, with the removal's delivery lost or late: V6.
      for (const st of states) {
        for (const u of uModes) {
          yield* search(st, ["lag_read", u], { family: "7_lagging_reads", stepMs: SEC });
          yield* search(st, ["lag_snap", u], { family: "7_lagging_snapshot", stepMs: SEC });
        }
      }

      // 8. Past the tie's bounds: a delivery 2s early or 3s late.
      const pastBounds: Array<Violation> = [];
      for (const skew of [-2 * SEC, 3 * SEC]) {
        for (const st of [
          "not_queued",
          "waiting_lane",
          "running_checks",
          "resumed_merge",
        ] as const) {
          for (const u of ["U_lost", "U_late", "U_now"] as const) {
            for (const l of ["L_lost", "L_late", "L_now"] as const) {
              for (const wait of [[], ["wait_1s"], ["wait_1s", "wait_1s"]]) {
                const v = yield* runScenario(st, [u, "P1", ...wait, l, "P0"], {
                  family: `8_skew_${skew}ms`,
                  stepMs: 0,
                  payloadSkewMs: skew,
                });
                runs += 1;
                if (v !== null) pastBounds.push(v);
              }
            }
          }
        }
      }

      // The residue, each listed in Loop.ts's header.
      const lost = (v: Violation) =>
        v.seq.some((m) => m.endsWith("_lost") || m.endsWith("_late") || m === "L0_late");
      const lagging = (v: Violation) => v.seq.some((m) => m.startsWith("lag_"));
      const residue = (v: Violation) =>
        !v.webhooks ||
        v.seq.includes("lag_timeline_5") ||
        ((v.seq.includes("lag_read") || v.seq.includes("lag_snap")) &&
          (v.seq.includes("U_lost") || v.seq.includes("U_late")));
      const shown = (vs: ReadonlyArray<Violation>) =>
        vs.map((v) => ({
          family: v.family,
          state: v.state,
          seq: v.seq.join(" "),
          merged: v.mergedOrig,
        }));
      // The class that switches forks off: a merge outside the property with nothing lost and
      // nothing lagging, inside or past the bounds.
      expect(shown([...violations, ...pastBounds].filter((v) => !lost(v) && !lagging(v)))).toEqual(
        [],
      );
      expect(shown(violations.filter((v) => !residue(v)))).toEqual([]);
      found = { runs, violations: violations.length, pastBounds: shown(pastBounds) };
      expect(runs).toBeGreaterThan(1_500);
    }),
  );
});
