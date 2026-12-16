// With the queue's write of the trigger on its way, an ending ends where main's ends with that
// label already on: where main's ending takes the label off, the write on its way is retired
// (`Pending.retireBehind`). A sample of `endingTrigger`, whose every case runs in the sweeps; the
// reviewer's case; and the rule on the commit itself.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import { Pending } from "@mergeloop/queue";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Reads } from "../src/Labels.ts";
import { endingCase } from "./support/endingTrigger.ts";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run, seed } from "./support/Run.ts";

const pr = (n: number) => n as PrNumber;
const MIN = 60_000;

describe("an ending with the queue's trigger write on its way", () => {
  it.effect.each([
    [2, "unsent", "removed"],
    [3, "unseen", "unstacked"],
    [2, "seen", "cancelled"],
  ] as const)("stack of %i, the write %s, the enqueue %s: as main", ([size, add, ending]) =>
    endingCase(size, add, ending),
  );
});

describe("a stack cancelled while a layer's trigger write is still in the outbox", () => {
  it.effect("doesNotResurrectAndMergeAfterThePersonRemovesTheTrigger", () => {
    const run = Run.new(
      new Fake((s) => {
        s.addStack(pr(10), [pr(1), pr(2)], [pr(1)]);
      }),
    );
    let addFails = 0;
    run.onCall = (_, name, args) =>
      Effect.sync(() => {
        if (addFails < 3 && name === "addLabel" && args[1] === 2 && args[2] === TRIGGER) {
          addFails += 1;
          run.gh.state.failNext.push("addLabel");
        }
      });
    run.at(15_000, (s) => {
      s.pr(pr(1)).labels = [];
    });
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.webhook();
        yield* run.alarms(
          Effect.map(Clock.currentTimeMillis, (now) => now >= 10 * MIN),
          600,
        );
        expect(run.merged()).toEqual([]);
      }),
      run.layer,
    );
  });
});

const changes = (q: QueueStore["Service"]) =>
  Effect.map(q.labelEffects, (es) =>
    es
      .filter((e) => e.pr === 1 && (e.op as { readonly label: string }).label === TRIGGER)
      .map((e) => {
        const op = e.op as { readonly change: string };
        return `${op.change}${Option.isSome(e.settled) ? " retired" : ""}`;
      }),
  );

describe("a step that takes a label off", () => {
  it.effect("retiresTheQueuesWritesPuttingItOnNotMadeYet", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const q = yield* QueueStore;
        const reads = new Reads();
        reads.saw(1, 1);
        const before = new Pending("before", 1, reads);
        before.label(pr(1), "add", TRIGGER);
        yield* before.commit(Option.none());
        const p = new Pending("off", 2, reads);
        p.label(pr(1), "add", TRIGGER);
        p.label(pr(1), "remove", TRIGGER);
        yield* p.commit(Option.none());
        expect(yield* changes(q)).toEqual(["add retired", "remove"]);
      }),
      run.layer,
    );
  });

  // One GitHub took is the label on, as on main: the removal takes it off.
  it.effect("leavesOneGitHubTookToTheRemoval", () => {
    const run = Run.new(new Fake((s) => s.addPr(pr(1))));
    run.review = { hold: () => Effect.succeedSome({ kind: "reviewing" } as const) };
    return Effect.provide(
      Effect.gen(function* () {
        yield* run.tick();
        const q = yield* QueueStore;
        yield* seed(
          (yield* RepoStore).transaction(
            Effect.gen(function* () {
              yield* q.enqueue(
                {
                  pr: pr(1),
                  op: { op: "label", pr: pr(1), change: "add", label: TRIGGER },
                  label: { decided: 1, after: 1 },
                },
                1,
              );
              const e = (yield* q.labelEffects).find(
                (e) => (e.op as { readonly change: string }).change === "add",
              );
              if (e !== undefined) yield* q.delivered(e.seq, 1);
            }),
          ),
        );
        const reads = new Reads();
        reads.saw(1, 1);
        const p = new Pending("off", 2, reads);
        p.label(pr(1), "remove", TRIGGER);
        yield* p.commit(Option.none());
        expect(yield* changes(q)).toEqual(["add", "remove"]);
      }),
      run.layer,
    );
  });
});
