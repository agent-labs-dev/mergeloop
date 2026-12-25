// The acquire, as the move and the start are modelled: the runner's machine against the job
// slots' own logic. Any number of sends of the acquire, each landing at any later time or never,
// answered Acquired, Held, AtCapacity or Stale, at any later time or never and in any order, with
// other jobs taking and freeing slots in between. Once the record is gone or the job has told, no
// lease of its attempt is held, and none appears later.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as JobSlots from "../src/JobSlots.ts";
import type * as J from "../src/job.ts";
import * as R from "../src/runner.ts";
import type * as Slots from "../src/slots.ts";

const KEY = "job";
const INSTALLATION = 7;

const request: J.Request = {
  requesterTag: "queue",
  installationId: INSTALLATION,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  task: "fix",
  params: { failures: [{ name: "test", details: "1 test failed" }] },
  agent: true,
  publishMode: "move",
  trunk: "main",
  trunkSha: "7".repeat(40),
  base: null,
  upstream: null,
  update: "rebase",
  settings: {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: "medium",
    verify: [],
    settingsUrl: null,
    onPlan: false,
  },
};

const pr = (headSha: string): J.Pr => ({
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha,
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
});

const random = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** A runner whose earlier attempts are always stopped: one attempt here, so never asked. */
const stopped: JobSlots.Runner = {
  confirm: () => Effect.succeed("stopped"),
  reconcile: () => Effect.succeed("stopped"),
  destroy: () => Effect.void,
};

/** What the runner's port makes of the slots' answer: a lease held is acquired, all else full. */
const port = (got: JobSlots.Acquire): R.Event["_tag"] =>
  got._tag === "Acquired" || got._tag === "Held" ? "LeaseAcquired" : "AtCapacity";

describe("the acquire", () => {
  it.effect(
    "once the record is gone or the job told, no lease of its attempt is held, and none appears later",
    () =>
      Effect.gen(function* () {
        const reached = new Map<string, number>();
        const saw = (what: string) => reached.set(what, (reached.get(what) ?? 0) + 1);
        for (let seed = 1; seed <= 400; seed++) {
          const next = random(seed);
          const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
          const storage = JobSlots.memoryStorage();
          const slots = yield* JobSlots.make(storage, stopped, { perInstallation: 1, total: 2 });
          const log: Array<string> = [];
          const fail = (why: string) => {
            throw new Error(`seed ${seed}: ${why}\n${log.slice(-40).join("\n")}`);
          };
          const time = Clock.currentTimeMillis;
          const first = R.step(
            undefined,
            { _tag: "Start", request, digest: "d", attempt: 1 },
            yield* time,
          );
          let job = first.job;
          const pending: Array<R.Command> = first.effects.filter((c) => c._tag !== "Reply");
          /** Sends of the acquire, each landing at the slots at any later time, or never. */
          const flying: Array<Slots.AcquireRequest> = [];
          const sent: Array<Slots.AcquireRequest> = [];
          /** Answers held back, to come in any order, or never. */
          const held: Array<R.Event> = [];
          /** Other jobs' keys holding a slot. */
          const others: Array<string> = [];
          let gone = false;
          let freed = false;
          const leased = () => storage.snapshot().get(KEY)?.attempt === 1;
          const check = (what: string) => {
            if (freed && leased()) fail(`${what}: the attempt holds a lease after it ended`);
          };
          const feed = (e: R.Event) =>
            Effect.gen(function* () {
              const now = yield* time;
              const o = R.step(job, e, now);
              log.push(`${now} ${JSON.stringify(e)} -> ${o.job ? R.stateOf(o.job) : "none"}`);
              job = o.job;
              pending.push(...o.effects.filter((c) => c._tag !== "Reply"));
              if (!gone && (job === undefined || job.phase._tag === "Notifying")) {
                gone = true;
                saw(job === undefined ? "record gone" : "told");
              }
            });
          /** An answer comes now, later, or never. */
          const answer = (e: R.Event) =>
            Effect.gen(function* () {
              const r = next();
              if (r < 0.5) yield* feed(e);
              else if (r < 0.85) held.push(e);
              else saw("answer lost");
            });
          const run = (c: R.Command) =>
            Effect.gen(function* () {
              const at = yield* time;
              if (!R.current(job, c, at)) return;
              log.push(`${at} run ${c._tag}`);
              if (c._tag === "AcquireLease") {
                const req = {
                  key: KEY,
                  installationId: INSTALLATION,
                  attempt: 1,
                  acceptedAt: c.acceptedAt,
                };
                sent.push(req);
                flying.push(req);
              } else if (c._tag === "ReleaseLease") {
                yield* slots.release(KEY, c.attempt);
                if (gone) freed = true;
              } else if (c._tag === "ReadPr")
                yield* answer(
                  next() < 0.5
                    ? { _tag: "GitHubUnavailable", attempt: c.attempt }
                    : { _tag: "PrRead", attempt: c.attempt, pr: pr("moved") },
                );
            });
          const land = (i: number) =>
            Effect.gen(function* () {
              const [req] = flying.splice(i, 1);
              if (req === undefined) return;
              const got = yield* slots.acquire(req);
              log.push(`${yield* time} acquire landed: ${got._tag}`);
              saw(`slots answered ${got._tag}`);
              if (freed) saw("an acquire landed after the release");
              check("an acquire landed");
              yield* answer({ _tag: port(got), attempt: req.attempt } as R.Event);
            });
          for (let step = 0; step < 120 && !gone; step++) {
            const op = pick([
              "run",
              "run",
              "land",
              "land",
              "send",
              "late",
              "alarm",
              "time",
              "other",
            ]);
            if (op === "run" && pending.length > 0) yield* run(pending.shift() as R.Command);
            else if (op === "land" && flying.length > 0)
              yield* land(Math.floor(next() * flying.length));
            else if (op === "send" && sent.length > 0) {
              // The shell sends it again: the same request, while the job still asks for it.
              const again = sent[0] as Slots.AcquireRequest;
              if (job !== undefined && R.stateOf(job) === "Accepting") {
                flying.push(again);
                saw("sent again");
              }
            } else if (op === "late" && held.length > 0)
              yield* feed(held.splice(Math.floor(next() * held.length), 1)[0] as R.Event);
            else if (op === "alarm" && job !== undefined) {
              const now = yield* time;
              yield* TestClock.adjust(Math.max(0, R.nextAlarm(job, now) - now));
              yield* feed({ _tag: "Alarm" });
            } else if (op === "time")
              yield* TestClock.adjust(pick([1_000, 20_000, 59_000, 61_000]));
            else if (op === "other") {
              // Another job takes a slot, or frees one.
              if (others.length > 0 && next() < 0.5) {
                const key = others.splice(Math.floor(next() * others.length), 1)[0] as string;
                yield* slots.release(key, 1);
                saw("a slot freed");
              } else {
                const key = `other${step}`;
                const got = yield* slots.acquire({
                  key,
                  installationId: pick([INSTALLATION, 8]),
                  attempt: 1,
                  acceptedAt: yield* time,
                });
                if (got._tag === "Acquired") others.push(key);
              }
            }
          }
          // From here every command runs, and every answer comes: the job ends.
          for (let step = 0; step < 200 && !gone; step++) {
            if (pending.length > 0) yield* run(pending.shift() as R.Command);
            else if (held.length > 0) yield* feed(held.shift() as R.Event);
            else if (job !== undefined) {
              const now = yield* time;
              yield* TestClock.adjust(Math.max(0, R.nextAlarm(job, now) - now));
              yield* feed({ _tag: "Alarm" });
            }
          }
          if (!gone) fail(`never ended: ${job ? R.stateOf(job) : "none"}`);
          // The ending's commands run, then whatever was sent lands, in any order, at any time, and
          // every answer comes.
          while (pending.length > 0) yield* run(pending.shift() as R.Command);
          if (!freed) fail("ended, and its lease was never released");
          check("the ending ran");
          while (flying.length > 0) {
            if (next() < 0.5) yield* TestClock.adjust(pick([1_000, 30_000, 61_000]));
            yield* land(Math.floor(next() * flying.length));
          }
          while (held.length > 0) yield* feed(held.shift() as R.Event);
          while (pending.length > 0) yield* run(pending.shift() as R.Command);
          check("everything landed");
        }
        for (const what of [
          "record gone",
          "told",
          "sent again",
          "answer lost",
          "a slot freed",
          "an acquire landed after the release",
          "slots answered Acquired",
          "slots answered Held",
          "slots answered AtCapacity",
          "slots answered Stale",
          "slots answered Superseded",
        ])
          expect(reached.get(what) ?? 0, what).toBeGreaterThan(0);
      }),
  );
});
