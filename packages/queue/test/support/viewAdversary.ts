// Rule 1, generated: the view may only withhold, so acting needs GitHub's own word. The view's
// overlay is replaced by an adversary that shows, at every read, any PR with the trigger and the
// failed label put on or taken off at random, and any label as on its way (`adding`). Over the
// model's starting states (`leavingModel.ts`' kinds), a person changing labels at random, the
// queue runs alarm after alarm; at every moment it takes a PR in, starts a job or asks GitHub for
// a merge, GitHub itself shows the trigger: on one layer of a stack to take it in or start it, on
// every layer to merge it. However the overlay is computed, that holds.
import { expect, it } from "@effect/vitest";
import { Lane, type PrNumber } from "@mergeloop/core";
import { Queue } from "@mergeloop/queue";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { type Show, ShowLabels, shown } from "../../src/Labels.ts";
import { FAILED, Fake, type State, TRIGGER } from "./FakeGitHub.ts";
import { KINDS } from "./leavingModel.ts";
import { Run } from "./Run.ts";

const MIN = 60_000;

/** A small deterministic generator: the same seed, the same run. */
const random = (seed: number) => {
  let x = seed * 2654435761 + 1;
  return () => {
    x = (x * 1103515245 + 12345) % 2147483648;
    return x / 2147483648;
  };
};

/** An overlay that shows whatever it likes: each label of the queue's on or off, or on its way. */
const adversary =
  (next: () => number): Show =>
  (pr, effects, read) => {
    const [view, settled] = shown(pr, effects, read);
    let labels = [...view.labels];
    for (const label of [TRIGGER, FAILED]) {
      // Mostly as GitHub shows it, so the queue gets on with merges; now and then not.
      const roll = next();
      if (roll < 0.02) labels = labels.filter((l) => l !== label);
      else if (roll < 0.5 && !labels.includes(label)) labels = [...labels, label];
    }
    const adding = [TRIGGER, FAILED].filter(() => next() < 0.1);
    return [{ ...view, labels, ...(adding.length === 0 ? {} : { adding }) }, settled];
  };

/** The layers GitHub has of the stack PR `n` is in, or `n` alone. */
const layersOf = (s: State, n: number): ReadonlyArray<number> => {
  for (const [, layers] of s.stacks) if (layers.includes(n as PrNumber)) return layers;
  return [n];
};
const onGitHub = (s: State, n: number) =>
  s.prs.has(n as PrNumber) && s.pr(n as PrNumber).labels.includes(TRIGGER);

export const adversaryCases = (kinds: ReadonlyArray<string>, seeds: ReadonlyArray<number>) =>
  it.effect.each(kinds.flatMap((kind) => seeds.map((seed) => ({ kind, seed }))))(
    "acts only on GitHub's own trigger, whatever the view shows: $kind, seed $seed",
    ({ kind, seed }) => {
      const k = KINDS[kind] as (typeof KINDS)[string];
      const run = Run.new(new Fake((s) => k.setup(s)));
      if (k.webhooks === true) run.config = { ...run.config, webhooks: true };
      const next = random(seed);
      const broken: Array<string> = [];
      const s = run.gh.state;
      // The PRs GitHub showed with the trigger in the reads since the step's snapshot: what its
      // decisions stand on.
      const saw = new Set<number>();
      // Each lane saved: an entry new to it, and an entry newly running, stand on GitHub's trigger.
      const before = new Map<string, Lane.Lane>();
      run.defect.lane = (trunk, lane) => {
        const was = before.get(trunk) ?? Lane.emptyLane;
        for (const e of lane.entries) {
          const prs = Lane.prs(e);
          const isNew = !was.entries.some((w) => w.number === e.number);
          const starts = Lane.isActive(lane, e.number) && !Lane.isActive(was, e.number);
          if ((isNew || starts) && !prs.some((n) => saw.has(n))) {
            broken.push(`${isNew ? "took in" : "started"} ${e.number} with no trigger on GitHub`);
          }
        }
        before.set(trunk, lane);
        return lane;
      };
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          // A person takes the trigger off a PR now and then, just as the queue reads it.
          if (name === "pullRequest" && next() < 0.15) {
            const p = s.pr(args[1] as PrNumber);
            if (p.labels.includes(TRIGGER)) p.labels = p.labels.filter((l) => l !== TRIGGER);
          }
          if (name === "snapshot") {
            saw.clear();
            for (const n of s.prs.keys()) if (onGitHub(s, n)) saw.add(n);
          }
          if (name === "pullRequest" && onGitHub(s, args[1] as number)) saw.add(args[1] as number);
          if (name !== "merge") return;
          const n = args[1] as number;
          if (!layersOf(s, n).every((m) => onGitHub(s, m))) {
            broken.push(`asked to merge ${n} with a layer GitHub shows unlabeled`);
          }
        });
      return Effect.provide(
        Effect.gen(function* () {
          const queue = yield* Queue;
          yield* TestClock.setTime(437);
          if (k.seed !== undefined) yield* k.seed;
          yield* queue.wake;
          const prs = [...s.prs.keys()];
          for (let i = 0; i < 120; i++) {
            yield* run.results(queue);
            yield* Effect.exit(queue.runDue);
            const now = yield* Clock.currentTimeMillis;
            if (i === 3 && k.provoke !== undefined) k.provoke(s);
            // A person, now and then, puts the trigger or the failed label on a PR, or takes it off.
            if (next() < 0.15 && prs.length > 0) {
              const n = prs[Math.floor(next() * prs.length)] as PrNumber;
              const label = next() < 0.7 ? TRIGGER : FAILED;
              const p = s.pr(n);
              p.labels = p.labels.includes(label)
                ? p.labels.filter((l) => l !== label)
                : [...p.labels, label];
            }
            const due = Option.getOrUndefined(yield* queue.nextAlarm);
            yield* TestClock.setTime(Math.max(now + 1, Math.min(due ?? now + MIN, now + MIN)));
          }
          expect(broken).toEqual([]);
        }),
        run.layer,
      ).pipe(Effect.provideService(ShowLabels, adversary(next)));
    },
  );
