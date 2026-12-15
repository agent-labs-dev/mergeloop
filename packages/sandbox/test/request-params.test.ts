// What a job is asked, kept: for every task, every field of the request, a review's and an
// answer's parameters among them, is covered by its digest, and is what the spec is made from
// after an eviction before the container starts.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";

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

/** Settings as a requester may encode them: any JSON, nested. */
const settingsOf = (rand: () => number, depth = 0): unknown => {
  const r = rand();
  if (depth > 2 || r < 0.3) return pick(rand, ["a", 1, true, null, "deep"]);
  if (r < 0.6) return [settingsOf(rand, depth + 1), settingsOf(rand, depth + 1)];
  return { model: "m", depth, inner: settingsOf(rand, depth + 1), effort: "high" };
};
const pick = <A>(rand: () => number, xs: ReadonlyArray<A>): A =>
  xs[Math.floor(rand() * xs.length)] as A;

const requestOf = (task: J.Task, rand: () => number): J.Request => ({
  requesterTag: task === "review" || task === "answer" ? task : "queue",
  installationId: 7,
  repoId: 42,
  requesterId: "w1",
  prNumber: 5,
  expectedHead: "head0",
  task,
  agent: true,
  publishMode: "move",
  ...(task === "review"
    ? {
        params: {
          _tag: "Review" as const,
          base: "base0",
          since: rand() < 0.5 ? null : "since0",
          settings: settingsOf(rand),
        },
      }
    : task === "answer"
      ? {
          params: {
            _tag: "Answer" as const,
            reviewId: 9,
            question: { id: "q1", finding: rand() < 0.5 ? null : "f1", body: "why?" },
            settings: settingsOf(rand),
          },
        }
      : {}),
});

/** Every leaf of `value`, by its path, each changed alone. */
const changedAlone = (
  value: unknown,
  path: ReadonlyArray<string | number> = [],
): Array<[string, unknown]> => {
  const change = (v: unknown): unknown =>
    typeof v === "string"
      ? `${v}x`
      : typeof v === "number"
        ? v + 1
        : typeof v === "boolean"
          ? !v
          : "was null";
  if (value === null || typeof value !== "object") return [[path.join("."), change(value)]];
  const out: Array<[string, unknown]> = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>))
    for (const [p, nv] of changedAlone(v, [...path, k])) out.push([p, nv]);
  return out;
};
const setAt = (value: unknown, path: ReadonlyArray<string>, to: unknown): unknown => {
  if (path.length === 0) return to;
  const [head, ...rest] = path as [string, ...Array<string>];
  if (Array.isArray(value)) {
    const copy = [...value];
    copy[Number(head)] = setAt(copy[Number(head)], rest, to);
    return copy;
  }
  const obj = value as Record<string, unknown>;
  return { ...obj, [head]: setAt(obj[head], rest, to) };
};

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "head0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
};

const TASKS: ReadonlyArray<J.Task> = ["rebase", "fix", "review", "answer"];

describe("what a job is asked", () => {
  it.effect("every field of every task's request, changed alone, changes its digest", () =>
    Effect.gen(function* () {
      let cases = 0;
      for (let seed = 1; seed <= 25; seed++)
        for (const task of TASKS) {
          const rand = prng(seed * 7 + task.length);
          const r = requestOf(task, rand);
          const digest = yield* JR.digestOf(r);
          for (const [path, to] of changedAlone(r)) {
            cases++;
            const other = setAt(r, path.split("."), to) as J.Request;
            expect(yield* JR.digestOf(other), `${task}: ${path}`).not.toBe(digest);
          }
          // Keys in another order are the same request.
          const reordered = Object.fromEntries(Object.entries(r).reverse()) as J.Request;
          expect(yield* JR.digestOf(reordered)).toBe(digest);
        }
      expect(cases).toBeGreaterThan(400);
    }),
  );

  it.effect(
    "its spec is made from what was asked, after an eviction before its container starts",
    () =>
      Effect.gen(function* () {
        for (let seed = 1; seed <= 10; seed++)
          for (const task of TASKS) {
            const request = requestOf(task, prng(seed));
            const s = {
              job: undefined as R.Job | undefined,
              owed: [] as Array<O.Owed>,
              nextId: 1,
              last: 0,
              alarm: null as number | null,
              box: undefined as M.Box | undefined,
              spec: undefined as string | undefined,
            };
            const lock = Semaphore.makeUnsafe(1);
            const storage: JR.Storage = {
              job: Effect.sync(() => s.job),
              putJob: (j) => Effect.sync(() => void Object.assign(s, { job: j })),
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
              setLastAttempt: (n) => Effect.sync(() => void Object.assign(s, { last: n })),
              purge: () => Effect.void,
              spec: Effect.sync(() => s.spec),
              putSpec: (spec) => Effect.sync(() => void Object.assign(s, { spec })),
              forgetSpec: Effect.sync(() => void Object.assign(s, { spec: undefined })),
              box: Effect.sync(() => s.box),
              putBox: (box) => Effect.sync(() => void Object.assign(s, { box })),
              transaction: (e) => Semaphore.withPermit(lock, e),
            };
            const alarm: O.Alarm = {
              get: Effect.sync(() => s.alarm),
              set: (at) => Effect.sync(() => void Object.assign(s, { alarm: at })),
              delete: Effect.sync(() => void Object.assign(s, { alarm: null })),
            };
            const made: Array<J.Request> = [];
            // The first instance is evicted as its container is started.
            let evicted = false;
            const ports = (first: boolean): JR.Ports => ({
              containers: {
                start: () => (first ? Effect.die("evicted") : Effect.succeed(true)),
                stop: () => Effect.void,
                status: () => Effect.succeed(true),
                destroy: () => Effect.void,
              },
              slots: {
                acquire: () => Effect.succeed("acquired" as const),
                release: () => Effect.void,
              },
              github: {
                readPr: () => Effect.succeed(pr),
                updateBranch: () => Effect.succeed("updated" as const),
                branchSha: () => Effect.succeed("head0"),
              },
              revoke: () => Effect.void,
              deliver: () => Effect.succeed(true),
              specOf: (job) => {
                made.push(job.request);
                evicted = first;
                return "spec";
              },
              check: () => Effect.succeed({ _tag: "Output", output: "o" }),
              parts: { put: () => Effect.succeed({ sha256: "s" }), delete: () => Effect.void },
            });
            const one = yield* JR.make(storage, alarm, ports(true));
            yield* Effect.exit(one.start(request));
            // A rebase starts a Publisher first, which fetches no spec from the mailbox.
            expect(evicted, task).toBe(task !== "rebase");
            // Rebuilt from what is stored alone: the request comes from the record.
            const stored = JSON.parse(JSON.stringify(s.job)) as R.Job;
            s.job = stored;
            const two = yield* JR.make(storage, alarm, ports(false));
            yield* two.alarm;
            expect(JR.canonical(stored.request), task).toBe(JR.canonical(request));
            for (const m of made) expect(JR.canonical(m), task).toBe(JR.canonical(request));
            expect(made.length > 0, task).toBe(task !== "rebase");
          }
      }),
  );

  it("takes an answer about a head the PR has since moved on from; nothing else", () => {
    for (const task of TASKS) {
      const got = J.derive(requestOf(task, prng(1)), { ...pr, headSha: "head1" });
      expect(got._tag, task).toBe(task === "answer" ? "Job" : "Refused");
    }
  });
});
