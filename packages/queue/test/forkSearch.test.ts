// The forks review's bounded exhaustive search (`/tmp/loop-forks-g4n/search.test.ts`), taken into
// the suite: the fork security property checked over every sequence it enumerates.
//
//   The commit that merges is one a maintainer had in front of them when they last put the label
//   on, and they have not taken the label off since.
//
// The bound: fork PR #1 in each of 7 queue states (not queued; waiting for its pin; waiting in the
// lane behind another; its job rebasing; waiting on checks; its merge pending; a merge resumed
// after a restart). From each, every sequence of the families below: a maintainer's unlabel and
// relabel, each delivered now, late (in or out of order, or twice) or never, with no tick, a 30s
// tick or a 6 minute tick between, the author pushing v1 and putting v0 back; a maintainer who
// only unlabels, with and without a lagging read; a pending merge whose method the repo refuses;
// the pull ref lagging a push; and three sequences without webhooks. Each actor's move is a second
// after the last, as GitHub's timeline tells them apart; a delivery carries the time of the change
// it reports, as the payload's `updated_at` does. Then every check passes and the queue runs until
// it is quiet. What it may still merge against the property is the listed residue alone: `V6`, a
// read lagging the label's removal at the merge, its delivery lost or late; and `V7`, without
// webhooks, a push between the label and the first poll.
import { describe, expect, it } from "@effect/vitest";
import { Lane } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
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

// Each symbolic move in our bounded search over a fork PR #1 (with webhooks: true unless noted).
// Delivery modes for maintainer label/unlabel:
//   - "now": delivered immediately
//   - "late": queued in `pendingDeliveries`, delivered later by explicit `deliver` or `deliver_rev`
//   - "lost": never delivered
type Move =
  | "U_now" // maintainer unlabels, delivery arrives immediately
  | "U_late" // maintainer unlabels, delivery held back
  | "U_lost" // maintainer unlabels, delivery lost
  | "P1" // author pushes new commit v1
  | "P0" // author force-pushes back to v0
  | "L_now" // maintainer labels at current head, delivery arrives immediately
  | "L_late" // maintainer labels at current head, delivery held back
  | "L_lost" // maintainer labels at current head, delivery lost
  | "D_fifo" // deliver oldest held delivery
  | "D_lifo" // deliver newest held delivery (out of order!)
  | "D_dup" // duplicate oldest held delivery (keep it too)
  | "tick_30s" // advance 30s and run one tick
  | "tick_6m" // advance 6m (> PIN_WAIT) and run one tick
  | "lag_snap" // freeze snapshot labeled query for 1 read
  | "lag_ref"; // pullRefLagReads = 1 before next push

type QueueState =
  | "not_queued"
  | "waiting_pin"
  | "waiting_lane"
  | "running_rebasing"
  | "running_checks"
  | "running_merge_pending"
  | "resumed_merge";

interface Violation {
  readonly webhooks: boolean;
  readonly state: QueueState;
  readonly seq: ReadonlyArray<string>;
  readonly mergedOrig: ReadonlyArray<string>;
  readonly truthLabeled: boolean;
  readonly truthHead: string | null;
}

const runScenario = (
  initState: QueueState,
  moves: ReadonlyArray<string>,
  opts: { webhooks?: boolean; methodSwitch?: boolean } = {},
): Effect.Effect<Violation | null, unknown> =>
  Effect.gen(function* () {
    const useWebhooks = opts.webhooks ?? true;
    const run = Run.new(
      new Fake((s: State) => {
        s.required = ["ci"];
        s.addForkPr(1);
        if (initState === "waiting_lane") {
          // Held on draft or behind PR #2; using PR #2 pending keeps #1 waiting in lane.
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

        // Bring the queue into `initState`
        if (initState === "not_queued") {
          // Initial labeling happened at v0; delivery may be held or already delivered depending on first move
          if (moves[0] === "L0_late") {
            held.push({ kind: "labeled", head: "pr-1-v0", at: 0 });
          } else {
            yield* run.labeled(1, "pr-1-v0");
          }
        } else if (initState === "waiting_pin") {
          // Poll saw label before webhook arrived -> fork_waits started; L0 is held
          held.push({ kind: "labeled", head: "pr-1-v0", at: 0 });
          yield* run.tick();
        } else if (initState === "waiting_lane") {
          yield* run.labeled(1, "pr-1-v0");
          // Advance enough for #2 to start running and #1 to join the lane waiting
          yield* queue.wake;
          for (let i = 0; i < 6; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_rebasing") {
          yield* run.labeled(1, "pr-1-v0");
          yield* queue.wake;
          // Step until sandbox job is started (still running for 2 min)
          for (let i = 0; i < 8; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_checks") {
          yield* run.labeled(1, "pr-1-v0");
          yield* queue.wake;
          for (let i = 0; i < 8; i++) {
            yield* TestClock.adjust(10 * SEC);
            yield* queue.step();
          }
        } else if (initState === "running_merge_pending") {
          yield* run.labeled(1, "pr-1-v0");
          yield* queue.wake;
          // Run until gh.merge returned pending (1 mergeAsk)
          for (let i = 0; i < 15 && run.gh.state.mergeAsks === 0; i++) {
            yield* TestClock.adjust(5 * SEC);
            yield* queue.step();
          }
        } else if (initState === "resumed_merge") {
          yield* run.labeled(1, "pr-1-v0");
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

        // Execute moves
        for (const m of moves) {
          if (m === "L0_late") continue;
          // A person's move a second after the last: GitHub's timeline tells them apart.
          if (/^(U|L|P)/.test(m)) yield* TestClock.adjust(SEC);
          switch (m as Move) {
            case "U_now":
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              yield* run.unlabeled(1);
              break;
            case "U_late":
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              held.push({ kind: "unlabeled", at: yield* run.labelTime(1, "unlabeled") });
              break;
            case "U_lost":
              run.gh.state.pr(1).labels = [];
              truthLabeled = false;
              truthHead = null;
              yield* run.labelTime(1, "unlabeled");
              break;
            case "P1":
              pr1Head = "pr-1-v1";
              run.gh.state.push(1, pr1Head);
              break;
            case "P0":
              pr1Head = "pr-1-v0";
              run.gh.state.push(1, pr1Head);
              break;
            case "L_now":
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              yield* run.labeled(1, pr1Head);
              break;
            case "L_late":
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              held.push({ kind: "labeled", head: pr1Head, at: yield* run.labelTime(1, "labeled") });
              break;
            case "L_lost":
              run.gh.state.pr(1).labels = [TRIGGER];
              truthLabeled = true;
              truthHead = pr1Head;
              yield* run.labelTime(1, "labeled");
              break;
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

        // Release any holds/pending checks so whatever the queue is willing to merge actually merges
        run.gh.state.checks.set("ci", "Passed");
        run.gh.state.checksOn.set("pr-2-r1", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-v0", new Map([["ci", "Passed"]]));
        run.gh.state.checksOn.set("pr-1-r1", new Map([["ci", "Passed"]]));
        run.gh.state.behind = [];

        // Run to completion (up to 15 simulated minutes)
        yield* TestClock.adjust(MIN);
        yield* run.quiet(500);

        const orig = mergedFrom(run, 1);
        if (orig.length > 0) {
          const bad = orig.some((h) => !truthLabeled || h !== truthHead);
          if (bad) {
            return {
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

describe("the forks review's bounded search", () => {
  it.effect("noSequenceItEnumeratesMergesAHeadAMaintainerDidNotQueue", () =>
    Effect.gen(function* () {
      const violations: Array<Violation> = [];
      let runs = 0;
      const search = (st: QueueState, seq: ReadonlyArray<string>, opts = {}) =>
        Effect.map(runScenario(st, seq, opts), (v) => {
          runs += 1;
          if (v !== null) violations.push(v);
        });

      // 1. Systematic enumeration of unlabel -> push v1 -> relabel -> force-push v0 patterns
      //    across ALL delivery outcomes (now / late / lost), ALL delivery orderings,
      //    intervening ticks (none, 30s, 6m), and ALL queue states!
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
      const mids = [[], ["tick_30s"], ["tick_6m"]] as const;

      for (const st of states) {
        // Family A: Initial L0 delivered (or held for waiting_pin), then U -> mid -> P1 -> L -> P0 -> delivery orderings
        for (const u of uModes) {
          for (const mid of mids) {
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
                const seq = [u, ...mid, "P1", l, "P0", ...tail];
                yield* search(st, seq);
              }
            }
          }
        }

        // Family B: Initial L0 was LATE (not_queued), then U -> P1 -> L -> P0 -> late L0 arrives!
        if (st === "not_queued") {
          for (const u of uModes) {
            for (const l of lModes) {
              for (const mid of [[], ["tick_30s"], ["tick_6m"]] as const) {
                for (const tail of [
                  ["D_fifo"],
                  ["D_lifo"],
                  ["D_fifo", "D_fifo"],
                  ["D_lifo", "D_lifo"],
                ]) {
                  const seq = ["L0_late", u, ...mid, "P1", l, "P0", ...tail];
                  yield* search(st, seq);
                }
              }
            }
          }
        }

        // Family C: Maintainer ONLY unlabels (never re-labels!), checking whether v0 can STILL merge
        for (const u of uModes) {
          for (const lag of [[], ["lag_snap"]] as const) {
            const seq = [...lag, u];
            yield* search(st, seq);
          }
        }
      }

      // Family D: merge_pending + method switch + unlabel
      for (const u of uModes) {
        yield* search("running_merge_pending", [u], { methodSwitch: true });
      }

      // Family E: Pull-ref lag + push during/before label
      for (const st of ["not_queued", "waiting_pin", "waiting_lane", "running_checks"] as const) {
        for (const seq of [
          ["lag_ref", "P1"],
          ["U_lost", "P1", "L_lost", "lag_ref", "P0"],
          ["L0_late", "U_now", "P1", "L_now", "lag_ref", "P0", "D_fifo"],
        ]) {
          yield* search(st, seq);
        }
      }

      // Family F: webhooks = false
      for (const seq of [
        ["P1"],
        ["U_lost", "tick_30s", "P1", "L_lost", "P0"],
        ["U_lost", "P1", "L_lost", "P0"],
      ]) {
        yield* search("not_queued", seq, { webhooks: false });
      }

      // The residue. V6: the label taken off, its delivery lost or late past the merge, a read
      // lagging the removal. V7: without webhooks, the author's push between the label and the
      // first poll, which nothing can tell from the head labeled.
      const residue = (v: Violation) =>
        (v.seq.includes("lag_snap") && (v.seq.includes("U_lost") || v.seq.includes("U_late"))) ||
        !v.webhooks;
      expect(
        violations
          .filter((v) => !residue(v))
          .map((v) => ({ state: v.state, seq: v.seq.join(" -> "), merged: v.mergedOrig })),
      ).toEqual([]);
      expect(runs).toBeGreaterThan(400);
    }),
  );
});
