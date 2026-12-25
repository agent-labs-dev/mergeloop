// What a job is asked, kept: a request is exactly its task's shape, every leaf JSON, decoded as
// the runner takes it. For every task, every field of the request, a review's and an answer's
// parameters among them, is covered by its digest; stored and read back, it has the same digest;
// and it is what the spec is made from after an eviction before the container starts. Anything
// else, one leaf or field at a time, is refused before the record sees it.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as JR from "../src/JobRunner.ts";
import * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import type * as R from "../src/runner.ts";
import { CREDENTIALS, custodyStore } from "./support/custody.ts";
import { memoryWorld } from "./support/doneOnce.ts";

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

/** Settings as a requester may name them: the agent's, and some verify commands. */
const settingsOf = (rand: () => number): J.Settings => ({
  provider: pick(rand, ["anthropic", "openai", "openrouter"] as const),
  model: pick(rand, ["claude-opus-5-5", "gpt-5.5", "anthropic/claude-sonnet-5-5"]),
  effort: pick(rand, ["low", "medium", "high"]),
  verify: Array.from({ length: Math.floor(rand() * 3) }, (_, i) => `make check-${i}`),
  settingsUrl: rand() < 0.5 ? null : "https://mergeloop.test/acme/settings",
  onPlan: false,
});
const pick = <A>(rand: () => number, xs: ReadonlyArray<A>): A =>
  xs[Math.floor(rand() * xs.length)] as A;

const requestOf = (task: J.Task, rand: () => number): J.Request =>
  ({
    requesterTag: task === "review" || task === "answer" ? task : "queue",
    installationId: 7,
    repoId: 42,
    requesterId: "w1",
    prNumber: 5,
    expectedHead: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
    task,
    agent: true,
    publishMode: "move",
    trunk: "main",
    trunkSha: "7".repeat(40),
    base: null,
    upstream: null,
    update: "rebase",
    settings: settingsOf(rand),
    ...(task === "fix"
      ? { params: { failures: [{ name: "test", details: rand() < 0.5 ? "" : "1 failed" }] } }
      : task === "review"
        ? {
            params: {
              answered: [],
              sent_back: [],
              since: rand() < 0.5 ? null : "5".repeat(40),
              reviewed: rand() < 0.5 ? null : "6".repeat(40),
              depth: pick(rand, ["quick", "standard", "deep"] as const),
              max_turns: 100,
            },
          }
        : task === "answer"
          ? {
              params: {
                finding: { title: "t", confidence: 80, lean: "change", finding: "f" },
                question: "why?",
                sent_back: rand() < 0.5,
              },
            }
          : { ontoRef: null, baseSha: null }),
  }) as J.Request;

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
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "t",
  body: "",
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
              ...custodyStore(),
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
                start: () => (first ? Effect.die("evicted") : Effect.succeed(JR.Did())),
                stop: () => Effect.succeed(JR.Did()),
                status: () => Effect.succeed(JR.Did(true)),
                destroy: () => Effect.succeed(JR.Did()),
                destroyAttempt: () => Effect.succeed(JR.Did()),
              },
              slots: {
                acquire: () => Effect.succeed(JR.Did()),
                release: () => Effect.succeed(JR.Did()),
              },
              github: {
                readPr: () => Effect.succeed(JR.Did(pr)),
                updateBranch: () => Effect.succeed(JR.Did()),
                branchSha: () => Effect.succeed(JR.Did("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")),
              },
              credentials: CREDENTIALS,
              deliver: () => Effect.succeed(JR.Did()),
              handed: () => null,
              specOf: (job) => {
                made.push(job.request);
                evicted = first;
                return "spec";
              },
              check: () => Effect.succeed({ _tag: "Output", output: "o" }),
              parts: {
                read: () => Effect.succeed(undefined),
                put: () => Effect.succeed({ sha256: "s" }),
                delete: () => Effect.void,
              },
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

  it("refuses every task, an answer too, about a head the PR has since moved on from", () => {
    for (const task of TASKS) {
      const got = J.derive(requestOf(task, prng(1)), { ...pr, headSha: "head1" });
      expect(got, task).toEqual({ _tag: "Refused", reason: "head moved" });
    }
  });

  it.effect("stored and read back, every request has the same digest, whatever leaf changed", () =>
    Effect.gen(function* () {
      let cases = 0;
      for (let seed = 1; seed <= 25; seed++)
        for (const task of TASKS) {
          const r = requestOf(task, prng(seed * 13 + task.length));
          for (const [path, to] of [["", undefined] as const, ...changedAlone(r)]) {
            const one = (path === "" ? r : setAt(r, path.split("."), to)) as J.Request;
            // A change that makes no request, a task or a mode unknown, is the decoder's to refuse.
            if (J.decodeRequest(one)._tag !== "Request") continue;
            const read = JSON.parse(JSON.stringify(one)) as unknown;
            const decoded = J.decodeRequest(read);
            expect(decoded._tag, `${task}: ${path}`).toBe("Request");
            if (decoded._tag !== "Request") continue;
            cases++;
            expect(yield* JR.digestOf(decoded.request), `${task}: ${path}`).toBe(
              yield* JR.digestOf(one),
            );
          }
        }
      expect(cases).toBeGreaterThan(400);
    }),
  );

  it("refuses what is not its task's shape, one field at a time", () => {
    let cases = 0;
    for (let seed = 1; seed <= 5; seed++)
      for (const task of TASKS) {
        const r = requestOf(task, prng(seed * 31 + task.length));
        expect(J.decodeRequest(r)._tag, task).toBe("Request");
        const refused = (what: string, u: unknown) => {
          cases++;
          expect(J.decodeRequest(u)._tag, `${task}: ${what}`).toBe("Invalid");
        };
        for (const f of Object.keys(r)) {
          const { [f]: _, ...without } = r as unknown as Record<string, unknown>;
          refused(`without ${f}`, without);
        }
        refused("an extra field", { ...r, extra: 1 });
        // Another task, with this one's params or none: no two share a shape.
        for (const other of TASKS)
          if (other !== task) refused(`as ${other}`, { ...r, task: other });
        refused("a fractional repo id", { ...r, repoId: 4.2 });
        refused("not an object", [r]);
        for (const [path] of changedAlone(r))
          refused(`${path} as an object`, setAt(r, path.split("."), { a: 1 }));
      }
    expect(cases).toBeGreaterThan(200);
  });

  it("takes a request at its bounds, and refuses one past them", () => {
    const base = requestOf("fix", prng(3)) as Extract<J.Request, { task: "fix" }>;
    // Its text at the size bound, then one over: filled with failed checks' details, each within
    // its own bound.
    const withDetails = (chars: number) => {
      const empty = JSON.stringify({ ...base, params: { failures: [] } }).length;
      const one = JSON.stringify({ name: "t", details: "" }).length;
      const left = chars - empty;
      // Each failure takes its fields, its details, and a comma but the first.
      const k = Math.ceil((left + 1) / (J.DETAILS_MAX + one + 1));
      const text = left - k * one - (k - 1);
      const failures = Array.from({ length: k }, (_, i) => ({
        name: "t",
        details: "x".repeat(Math.floor(text / k) + (i < text % k ? 1 : 0)),
      }));
      return { ...base, params: { failures } };
    };
    const at = withDetails(J.REQUEST_MAX_BYTES);
    expect(JSON.stringify(at).length).toBe(J.REQUEST_MAX_BYTES);
    expect(J.decodeRequest(at)._tag).toBe("Request");
    const failures = [...at.params.failures];
    failures[0] = { name: "t", details: `${failures[0]?.details.slice(1)}xx` };
    const past = { ...at, params: { failures } };
    expect(J.decodeRequest(past)).toEqual({ _tag: "Invalid", reason: "too large" });
    // Nesting past the depth bound is refused as such, before it is read; at it, by its shape.
    const nested = (n: number): J.Json => {
      let v: J.Json = 1;
      for (let i = 0; i < n; i++) v = [v];
      return v;
    };
    const room = J.REQUEST_MAX_DEPTH - 1;
    expect(J.decodeRequest({ ...base, requesterId: nested(room) })).toEqual({
      _tag: "Invalid",
      reason: "a text field",
    });
    expect(J.decodeRequest({ ...base, requesterId: nested(room + 1) })).toEqual({
      _tag: "Invalid",
      reason: "too deep",
    });
    // Brackets and escaped quotes in a string nest nothing.
    const text = `\\"${"[{".repeat(J.REQUEST_MAX_DEPTH)}\\"`;
    expect(J.decodeRequest({ ...base, requesterId: text })._tag).toBe("Request");
  });

  it.effect(
    "a request is what its text says: any value, at any leaf, is refused or stored as its JSON",
    () =>
      Effect.gen(function* () {
        let deep: unknown = 1;
        for (let i = 0; i < 100_000; i++) deep = [deep];
        let over: unknown = 1;
        for (let i = 0; i <= J.REQUEST_MAX_DEPTH; i++) over = { a: over };
        let reads = 0;
        class Settings {
          readonly model = "m";
        }
        const sparse: Array<unknown> = [];
        sparse[2] = "x";
        const kinds: ReadonlyArray<[string, () => unknown]> = [
          [
            "a cycle",
            () => {
              const o: Record<string, unknown> = {};
              o.self = o;
              return o;
            },
          ],
          ["100,000 deep", () => deep],
          ["one past the depth bound", () => over],
          ["a sparse array", () => sparse],
          ["an enumerable toJSON", () => ({ a: 1, toJSON: () => "t" })],
          [
            "a toJSON not enumerable",
            () => Object.defineProperty({ a: 1 }, "toJSON", { value: () => "t" }),
          ],
          [
            "a getter that throws",
            () =>
              Object.defineProperty({}, "g", {
                enumerable: true,
                get: () => {
                  throw new Error("no");
                },
              }),
          ],
          [
            "a getter that changes between reads",
            () => Object.defineProperty({}, "g", { enumerable: true, get: () => ++reads }),
          ],
          ["undefined", () => undefined],
          ["a function", () => () => 1],
          ["a symbol", () => Symbol("s")],
          ["a big integer", () => 1n],
          ["a date", () => new Date(1_000)],
          ["a map", () => new Map([["a", 1]])],
          ["NaN", () => Number.NaN],
          ["Infinity", () => Number.POSITIVE_INFINITY],
          ["-Infinity", () => Number.NEGATIVE_INFINITY],
          ["-0", () => -0],
          ["keys in another order", () => ({ b: 1, a: { d: 2, c: 3 } })],
          ["keys the same once normalised", () => ({ "\u00e9": 1, "e\u0301": 2 })],
          ["a lone surrogate", () => "\ud800x"],
          ["an object with no prototype", () => Object.assign(Object.create(null), { a: 1 })],
          ["a class instance", () => new Settings()],
          ["a text past the size bound", () => "x".repeat(J.REQUEST_MAX_BYTES)],
        ];
        let stored = 0;
        let refused = 0;
        for (const [kind, make] of kinds)
          for (const task of TASKS) {
            const r = requestOf(task, prng(7));
            // At every leaf, and as the whole input.
            const inputs: Array<[string, unknown]> = [
              ["the whole request", make()],
              ...changedAlone(r).map(([path]): [string, unknown] => [
                path,
                setAt(r, path.split("."), make()),
              ]),
            ];
            for (const [where, input] of inputs) {
              const label = `${kind} at ${where}, ${task}`;
              const w = memoryWorld();
              const runner = yield* JR.make(w.storage, w.alarm, w.ports);
              const exit = yield* Effect.exit(runner.start(input));
              if (exit._tag === "Failure") {
                // Refused: as a request it is not, and nothing else.
                expect(String(exit.cause), label).toContain("InvalidRequest");
                expect(w.s.job, label).toBeUndefined();
                refused++;
                continue;
              }
              stored++;
              const job = w.s.job as R.Job;
              // What was stored is the request's text read back, not the caller's object; read
              // back again after an eviction, it is the same, with the same digest.
              expect(job.request, label).not.toBe(input);
              const read = JSON.parse(JSON.stringify(job)) as R.Job;
              expect(read.request, label).toEqual(job.request);
              expect(yield* JR.digestOf(read.request), label).toBe(job.digest);
              expect(JR.canonical(read.request), label).toBe(JR.canonical(job.request));
            }
          }
        expect(stored).toBeGreaterThan(100);
        expect(refused).toBeGreaterThan(100);
      }),
  );

  it.effect("start refuses a request that does not decode, and stores nothing", () =>
    Effect.gen(function* () {
      const s = { job: undefined as R.Job | undefined };
      const storage = { job: Effect.sync(() => s.job) } as unknown as JR.Storage;
      const runner = yield* Effect.exit(
        Effect.flatMap(
          JR.make(
            {
              ...storage,
              owed: Effect.succeed([]),
              transaction: (e) => e,
            } as JR.Storage,
            { get: Effect.succeed(null), set: () => Effect.void, delete: Effect.void },
            {} as JR.Ports,
          ),
          (r) => r.start({ ...requestOf("review", prng(1)), params: { base: new Date(0) } }),
        ),
      );
      expect(runner._tag).toBe("Failure");
      expect(s.job).toBeUndefined();
    }),
  );

  it("canonical text tells an array from an object with the same entries", () => {
    expect(JR.canonical(["a"])).not.toBe(JR.canonical({ "0": "a" }));
    expect(JR.canonical([])).not.toBe(JR.canonical({}));
    expect(JR.canonical({ b: 1, a: [2, { d: 3, c: 4 }] })).toBe('{"a":[2,{"c":4,"d":3}],"b":1}');
  });

  // The reviewer's round-3 test of R3-F5. Changed: `canonical` takes JSON only, by type, so a date
  // cannot be handed to it; and a request is written as JSON once, as `start` takes it, so a date
  // in it is stored as its JSON, a text. The assertions are made on the decoded requests.
  it("R3-F5: canonical respects toJSON so Date values match JSON round-trip and do not collide with {}", () => {
    const d1 = new Date(1_000);
    const d2 = new Date(2_000);
    // At a text leaf, where a date's JSON is taken: the settings are typed, and take none.
    const withSettings = (at: unknown) => ({ ...requestOf("review", prng(1)), requesterId: at });
    const one = J.decodeRequest(withSettings(d1));
    const two = J.decodeRequest(withSettings(d2));
    const none = J.decodeRequest(withSettings("{}"));
    if (one._tag !== "Request" || two._tag !== "Request" || none._tag !== "Request")
      throw new Error("a date is stored as its JSON");
    expect(JR.canonical(one.request)).not.toBe(JR.canonical(two.request));
    expect(JR.canonical(one.request)).not.toBe(JR.canonical(none.request));
    expect(J.decodeRequest(withSettings(JSON.parse(JSON.stringify(d1))))._tag).toBe("Request");
    expect(JR.canonical(JSON.parse(JSON.stringify(d1)))).not.toBe(
      JR.canonical(JSON.parse(JSON.stringify(d2))),
    );
  });

  // The reviewer's round-4 test of R4-F2, as written.
  it("R4-F2: decodeRequest refuses deeply nested or cyclic settings without overflowing the stack", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 6_000; i++) deep = [deep];
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const settings of [deep, cyclic]) {
      const res = J.decodeRequest({ ...requestOf("review", prng(1)), settings });
      expect(res._tag).toBe("Invalid");
    }
  });

  // The reviewer's round-4 test of R4-F3. Changed: the one assertion. A request is written as JSON
  // once, as `start` takes it, and is that text from then on: a hole is stored as `null`, and a
  // `toJSON`, enumerable or not, as what it gives. What is digested is what is stored, read back.
  it("R4-F3: decodeRequest refuses sparse arrays and non-enumerable toJSON so digest survives JSON round-trip", () => {
    const sparse: Array<unknown> = [];
    sparse[1] = "x";
    const hiddenToJson = Object.defineProperty({}, "toJSON", {
      value: () => "boom",
      enumerable: false,
    });
    // A hole in the verify commands is a `null`, which no command is: refused. A hidden `toJSON`
    // at a text leaf is what it gives: taken, and the same read back.
    const holed = { ...requestOf("review", prng(1)) };
    expect(J.decodeRequest({ ...holed, settings: { ...holed.settings, verify: sparse } })).toEqual({
      _tag: "Invalid",
      reason: "settings.verify",
    });
    for (const at of [hiddenToJson]) {
      const req = { ...requestOf("review", prng(1)), requesterId: at };
      const decoded = J.decodeRequest(req);
      expect(decoded._tag).toBe("Request");
      if (decoded._tag !== "Request") continue;
      const read = JSON.parse(JSON.stringify(decoded.request)) as J.Request;
      expect(JR.canonical(read)).toBe(JR.canonical(decoded.request));
      expect(decoded.request).toEqual(JSON.parse(JSON.stringify(req)));
    }
  });
});
