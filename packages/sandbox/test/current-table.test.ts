// What is current is what the properties want (`test/support/wanted.ts`, stated apart from the
// machine's table), for every command, and nothing stale is sent, however the object wakes.
// Records and the commands the machine issues are collected from seeded walks. For each command,
// as issued and changed one field at a time, judged by its record, by that record as if the job
// began almost its ceiling ago, and by each later record of its walk, at times either side of
// every deadline, `current` agrees with the oracle. And each made stale one way at a time, owed
// and tried once, is sent by no wakeup of the object, and struck at once, not at its retry: the
// alarm, the alarm with the record's tick due, an outside event, a rebuild then the alarm,
// another command's answer.
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";
import type * as J from "../src/job.ts";
import * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "./support/request.ts";
import { CROSSINGS, crossing } from "./support/times.ts";
import { wanted } from "./support/wanted.ts";

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
};
const request = (task: J.Task): J.Request => requestOf(task);

const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Every gap a walk took. */
const gaps = new Set<number>();

type Sent = { readonly job: R.Job; readonly c: O.Action; readonly now: number };

/** A seeded walk of the machine: what it issued, each with its record and the time. */
const walk = (seed: number): Array<Sent> => {
  const rand = prng(seed);
  let crossed = 0;
  const pick = <A>(xs: ReadonlyArray<A>): A => xs[Math.floor(rand() * xs.length)] as A;
  let now = 0;
  let { job, effects } = R.step(
    undefined,
    {
      _tag: "Start",
      request: request(pick(["review", "fix", "rebase"] as const)),
      digest: "d",
      attempt: 1,
    },
    now,
  );
  const sent: Array<Sent> = [];
  const take = () => {
    if (job !== undefined)
      for (const c of effects) if (c._tag !== "Reply") sent.push({ job, c, now });
  };
  take();
  for (let i = 0; i < 80 && job !== undefined; i++) {
    const j: R.Job = job;
    const id = { attempt: j.attempt, run: "run" in j.phase ? (j.phase.run as number) : 0 };
    const p = j.phase as Partial<{ updates: number; reads: number }>;
    const all: Array<R.Event> = [
      { _tag: "Alarm" },
      { _tag: "LeaseAcquired", attempt: j.attempt },
      { _tag: "PrRead", attempt: j.attempt, pr },
      { _tag: "SpecFetched", ...id },
      { _tag: "PublisherFetched", ...id },
      { _tag: "ContainerStarted", ...id },
      { _tag: "StartSent", ...id },
      { _tag: "Done", ...id, result: { _tag: "Output", output: "o" } },
      { _tag: "Prepared", ...id, report: { _tag: "Clean", created: "new" } },
      { _tag: "Published", ...id, report: { _tag: "Created", created: "new" } },
      { _tag: "ContainerStatus", ...id, check: j.checks, running: rand() < 0.3 },
      { _tag: "RunsDestroyed", ...id },
      { _tag: "UpdateSent", attempt: j.attempt, update: p.updates ?? 0 },
      { _tag: "BranchUpdateFailed", attempt: j.attempt, update: p.updates ?? 0 },
      {
        _tag: "BranchRead",
        attempt: j.attempt,
        read: p.reads ?? 0,
        sha: pick(["a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0", "other"]),
      },
      { _tag: "DeliveryFailed", attempt: j.attempt },
      { _tag: "Cancel", digest: "d" },
    ];
    const accepted = all.filter((x) => R.ACCEPTS[R.stateOf(j)].includes(x._tag));
    const e: R.Event = accepted.length > 0 && rand() < 0.9 ? pick(accepted) : pick(all);
    // Mostly a moment on, so a job gets far; else the walk's next crossing of a time the
    // package counts by: each seed starts at its own, so the seeds between them take every one.
    const gap = rand() < 0.7 ? pick([0, 0, 0, 1_000, 1_000]) : crossing(seed * 7 + crossed++);
    gaps.add(gap);
    now += gap;
    ({ job, effects } = R.step(j, e, now));
    take();
  }
  return sent;
};

/**
 * Each command's own deadline, as the properties state it, from the record and apart from the
 * table: an acquire and the PR's read at the start's staleness; a start at its boot deadline, its
 * phase's, or the job's ceiling; a liveness check at the same, once fetched without the boot
 * deadline; an update at the move's; a last read at the confirmation's; a delivery 24 hours on
 * from the first.
 */
const deadlineOf = (job: R.Job, c: O.Action): number => {
  const p = job.phase as Partial<{
    bootDeadline: number;
    deadline: number | null;
    awaiting: string;
    firstNotifyAt: number;
  }>;
  switch (c._tag) {
    case "AcquireLease":
    case "ReadPr":
      return job.acceptedAt + R.STALE_MS;
    case "StartContainer":
      return Math.min(
        p.bootDeadline ?? Infinity,
        p.deadline ?? Infinity,
        job.acceptedAt + R.JOB_CEILING_MS,
      );
    case "UpdateBranch":
      return p.deadline ?? Infinity;
    case "ReadBranch":
      return p.awaiting === "confirming" ? (p.deadline ?? Infinity) : Infinity;
    case "Deliver":
      return (p.firstNotifyAt ?? Infinity) + R.NOTIFY_FOR_MS;
    case "CheckContainer":
      return c.inactivityTimeoutMs === undefined
        ? Infinity
        : Math.min(
            (p as { fetched?: boolean }).fetched === true ? Infinity : (p.bootDeadline ?? Infinity),
            p.deadline ?? Infinity,
            job.acceptedAt + R.JOB_CEILING_MS,
          );
    default:
      return Infinity;
  }
};

/** Each way `s` can be stale, alone: a label, and the record, command and time it is judged at. */
const stale = (s: Sent, later: ReadonlyArray<Sent>): Array<[string, R.Job, O.Action, number]> => {
  const { job, c, now } = s;
  const out: Array<[string, R.Job, O.Action, number]> = [
    ["another attempt", job, { ...c, attempt: c.attempt + 1 } as O.Action, now],
    ["an earlier attempt", job, { ...c, attempt: c.attempt - 1 } as O.Action, now],
  ];
  if ("run" in c) out.push(["another run", job, { ...c, run: c.run + 1 } as O.Action, now]);
  for (const counter of ["check", "update", "read", "delivery"] as const)
    if (counter in c)
      out.push([
        `an earlier ${counter}`,
        job,
        {
          ...c,
          [counter]: ((c as unknown as Record<string, number>)[counter] ?? 0) - 1,
        } as O.Action,
        now,
      ]);
  const until = deadlineOf(job, c);
  if (Number.isFinite(until)) out.push(["at its deadline", job, c, until]);
  // A record further on, of the same attempt, that no longer wants it.
  const moved = later.find((l) => l.job.attempt === job.attempt && !wanted(l.job, c, l.now));
  if (moved !== undefined)
    out.push([`moved on to ${R.stateOf(moved.job)}`, moved.job, c, moved.now]);
  return out;
};

/** `c`, and `c` with each field it names changed alone: attempt, run, counter, and kind of check. */
const variants = (c: R.Command): Array<R.Command> => {
  if (c._tag === "Reply") return [c];
  const out: Array<R.Command> = [
    c,
    { ...c, attempt: c.attempt + 1 },
    { ...c, attempt: c.attempt - 1 },
  ];
  if ("run" in c)
    out.push({ ...c, run: c.run + 1 } as R.Command, { ...c, run: c.run - 1 } as R.Command);
  for (const counter of ["check", "update", "read", "delivery"] as const)
    if (counter in c) {
      const n = (c as unknown as Record<string, number>)[counter] ?? 0;
      out.push({ ...c, [counter]: n - 1 } as R.Command, { ...c, [counter]: n + 1 } as R.Command);
    }
  if (c._tag === "CheckContainer")
    out.push(
      c.inactivityTimeoutMs === undefined
        ? { ...c, inactivityTimeoutMs: R.JOB_CEILING_MS }
        : { _tag: "CheckContainer", attempt: c.attempt, run: c.run, check: c.check },
    );
  return out;
};

/** `s`'s record as if the job began almost its ceiling ago: the ceiling first of its deadlines. */
const aged = (s: Sent): Sent => ({
  ...s,
  job: { ...s.job, acceptedAt: s.now + 1_000 - R.JOB_CEILING_MS },
});

/** Times to judge `c` by `job` at: then, and either side of every deadline the record holds. */
const timesOf = (job: R.Job, now: number): Array<number> => {
  const p = job.phase as Partial<{
    bootDeadline: number;
    deadline: number | null;
    firstNotifyAt: number;
  }>;
  const edges = [
    job.acceptedAt + R.STALE_MS,
    job.acceptedAt + R.JOB_CEILING_MS,
    p.bootDeadline,
    p.deadline,
    p.firstNotifyAt === undefined ? undefined : p.firstNotifyAt + R.NOTIFY_FOR_MS,
  ].filter((t): t is number => typeof t === "number");
  return [now, ...edges.flatMap((t) => [t - 1, t, t + 1])];
};

/** The object, over `job` with `c` owed and due, woken `how`: whether it sent `c`. */
const wakes = (how: string, job: R.Job, c: O.Action, now: number) =>
  Effect.gen(function* () {
    const s = {
      job: { ...job, tickAt: how === "the alarm, its tick due" ? now : Infinity } as
        | R.Job
        | undefined,
      // Tried once, and not yet due again: struck at once, as no longer the job's, not at its retry.
      owed: [{ id: 1, command: c, at: now + R.STOP_TICK_MS, tries: 1 }] as Array<O.Owed>,
      nextId: 2,
      last: job.attempt,
      alarm: null as number | null,
    };
    const lock = Semaphore.makeUnsafe(1);
    const storage: O.Storage = {
      job: Effect.sync(() => s.job),
      putJob: (j) =>
        Effect.sync(() => {
          s.job = j;
        }),
      owed: Effect.sync(() => [...s.owed]),
      owe: (cs, at) =>
        Effect.sync(() => {
          for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
        }),
      retry: (id, at) =>
        Effect.sync(() => {
          s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
        }),
      strike: (id) =>
        Effect.sync(() => {
          s.owed = s.owed.filter((o) => o.id !== id);
        }),
      lastAttempt: Effect.sync(() => s.last),
      setLastAttempt: (n) =>
        Effect.sync(() => {
          s.last = n;
        }),
      purge: () => Effect.void,
      transaction: (e) => Semaphore.withPermit(lock, e),
    };
    const alarm: O.Alarm = {
      get: Effect.sync(() => s.alarm),
      set: (at) =>
        Effect.sync(() => {
          s.alarm = at;
        }),
      delete: Effect.sync(() => {
        s.alarm = null;
      }),
    };
    const ran: Array<O.Action> = [];
    const world: O.World = { run: (x) => Effect.sync(() => void ran.push(x)) };
    const at = yield* Clock.currentTimeMillis;
    if (now > at) yield* TestClock.adjust(now - at);
    let obj = yield* O.serve(storage, alarm, world);
    if (how === "an outside event") yield* obj.event({ _tag: "Cancel", digest: "another" });
    else if (how === "another command's answer") {
      // A current revoke owed first: its answer done, the drain goes on to what is owed after it.
      s.owed.unshift({ id: 0, command: { _tag: "Revoke", attempt: job.attempt }, at: 0, tries: 0 });
      yield* obj.event({ _tag: "Cancel", digest: "another" });
    } else {
      if (how === "a rebuild, then the alarm") obj = yield* O.serve(storage, alarm, world);
      yield* obj.alarm;
    }
    return { sent: ran.includes(c), owed: s.owed.some((o) => o.command === c) };
  });

const WAKEUPS = [
  "the alarm",
  "the alarm, its tick due",
  "an outside event",
  "a rebuild, then the alarm",
  "another command's answer",
] as const;

describe("what is current, by the table", () => {
  it("agrees with what the properties want: every command, changed every way, at every edge", () => {
    const wrong: Array<string> = [];
    const kinds = new Set<string>();
    let cases = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const sent = walk(seed);
      for (const [i, s] of sent.entries())
        for (const by of [s, aged(s), ...sent.slice(i + 1, i + 4)])
          for (const c of [
            ...variants(s.c),
            ...variants({ _tag: "Purge", attempt: by.job.attempt }),
            { _tag: "Reply", reply: { _tag: "Refused", reason: "Accepting" } } as const,
          ])
            for (const t of timesOf(by.job, by.now)) {
              cases++;
              kinds.add(c._tag);
              const got = R.current(by.job, c, t);
              if (got !== wanted(by.job, c, t))
                wrong.push(
                  `seed ${seed}: ${JSON.stringify(c)} by ${R.stateOf(by.job)} at ${t}: current ${got}`,
                );
            }
      // The record gone: only what is judged by who receives it.
      for (const s of sent)
        for (const c of variants(s.c))
          if (R.current(undefined, c, s.now) !== wanted(undefined, c, s.now))
            wrong.push(`seed ${seed}: ${c._tag} with no record`);
    }
    expect(wrong.slice(0, 10)).toEqual([]);
    console.log(`current against the oracle: ${cases} cases`);
    expect([...kinds].sort()).toEqual(
      [...Object.keys(R.WANTED), "ReleaseLease", "Revoke", "Purge", "Reply"].sort(),
    );
    // The walks crossed every time the package counts by.
    expect(CROSSINGS.filter((ms) => !gaps.has(ms))).toEqual([]);
  });

  it.effect(
    "every command, every way of being stale, every wakeup: nothing stale is sent",
    () =>
      Effect.gen(function* () {
        const wrong: Array<string> = [];
        const cases = new Map<string, number>();
        for (let seed = 1; seed <= 200; seed++) {
          const sent = walk(seed);
          sent.forEach((s) => {
            if (s.c._tag !== "Purge" && !R.current(s.job, s.c, s.now))
              wrong.push(`seed ${seed}: ${s.c._tag} not current as it was issued`);
          });
          for (const [i, s] of sent.entries())
            for (const [how, job, c, now] of stale(s, sent.slice(i + 1))) {
              const key = `${c._tag} / ${how.startsWith("moved on") ? "moved on" : how}`;
              if ((cases.get(key) ?? 0) >= 2) continue;
              // Stale by the oracle: one it still wants, as a revoke of another attempt, is not.
              if (wanted(job, c, now)) continue;
              for (const wake of WAKEUPS) {
                const r = yield* wakes(wake, job, c, now);
                if (r.sent || r.owed)
                  wrong.push(
                    `seed ${seed}: ${c._tag}, ${how}, woken by ${wake}: ${r.sent ? "sent" : "left owed"}`,
                  );
              }
              cases.set(key, (cases.get(key) ?? 0) + 1);
            }
        }
        expect(wrong.slice(0, 10)).toEqual([]);
        const total = [...cases.values()].reduce((n, k) => n + k, 0);
        console.log(
          `stale cases: ${total} (${cases.size} kinds), each woken ${WAKEUPS.length} ways`,
        );
        // Every command, and each way it can be stale, was reached.
        const kinds = new Set([...cases.keys()].map((k) => k.split(" / ")[0]));
        for (const t of Object.keys(R.WANTED)) expect([...kinds], t).toContain(t);
        for (const way of [
          "another attempt",
          "another run",
          "an earlier check",
          "an earlier update",
          "an earlier read",
          "an earlier delivery",
          "at its deadline",
          "moved on",
        ])
          expect(
            [...cases.keys()].some((k) => k.endsWith(way)),
            way,
          ).toBe(true);
      }),
    300_000,
  );
});
