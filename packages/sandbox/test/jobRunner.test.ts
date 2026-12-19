// The runner's object as the outside reaches it, over fakes of its ports: each call becomes a
// machine event or is dropped, each command runs on its port, the mailbox stores in this object,
// and the slots are answered while a start waits on them.
import { describe, expect, it } from "@effect/vitest";
import { NO_CREDENTIAL_MAX } from "@mergeloop/proxy";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import { TestClock } from "effect/testing";
import * as JR from "../src/JobRunner.ts";
import type * as J from "../src/job.ts";
import type * as M from "../src/mailbox.ts";
import type * as O from "../src/RunnerObject.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";
import { CREDENTIALS, custodyStore } from "./support/custody.ts";

const request = (more: Partial<J.Request> = {}): J.Request =>
  requestOf(more.task ?? "review", more);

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

/** Storage in memory: the runner's record and outbox, the mailbox's box, and the spec. */
/** The record of the last store made, for the fakes' log of what a delivery's message tells. */
let current: { readonly job: R.Job | undefined } | undefined;
const toldOf = (j: R.Job | undefined) =>
  j !== undefined && "result" in j.phase
    ? j.phase.result._tag === "Output"
      ? j.phase.result.output
      : j.phase.result.failure
    : "none";

const memory = () => {
  const s = {
    job: undefined as R.Job | undefined,
    owed: [] as Array<O.Owed>,
    nextId: 1,
    last: 0,
    alarm: null as number | null,
    box: undefined as M.Box | undefined,
    spec: undefined as string | undefined,
  };
  current = s;
  const lock = Semaphore.makeUnsafe(1);
  const op = <A>(f: () => A) => Effect.andThen(Effect.yieldNow, Effect.sync(f));
  const storage: JR.Storage = {
    job: op(() => s.job),
    putJob: (job) =>
      op(() => {
        s.job = job;
      }),
    owed: op(() => [...s.owed]),
    owe: (cs, at) =>
      op(() => {
        for (const command of cs) s.owed.push({ id: s.nextId++, command, at, tries: 0 });
      }),
    retry: (id, at) =>
      op(() => {
        s.owed = s.owed.map((o) => (o.id === id ? { ...o, at, tries: o.tries + 1 } : o));
      }),
    strike: (id) =>
      op(() => {
        s.owed = s.owed.filter((o) => o.id !== id);
      }),
    lastAttempt: op(() => s.last),
    setLastAttempt: (n) =>
      op(() => {
        s.last = n;
      }),
    purge: (attempt) =>
      op(() => {
        if (s.job !== undefined && s.job.attempt <= attempt) s.job = undefined;
        if (s.box !== undefined && s.box.attempt <= attempt) s.box = undefined;
        if (s.job === undefined) s.spec = undefined;
      }),
    spec: op(() => s.spec),
    ...custodyStore(),
    putSpec: (spec) =>
      op(() => {
        s.spec = spec;
      }),
    forgetSpec: op(() => {
      s.spec = undefined;
    }),
    box: op(() => s.box),
    putBox: (box) =>
      op(() => {
        s.box = box;
      }),
    // All of it or none: a failure rolls back what it wrote.
    transaction: (effect) =>
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          const saved = { ...s, owed: [...s.owed] };
          return Effect.onExit(effect, (exit) =>
            Effect.sync(() => {
              if (exit._tag === "Failure") Object.assign(s, saved);
            }),
          );
        }),
      ),
  };
  const alarm: O.Alarm = {
    get: op(() => s.alarm),
    set: (at) =>
      op(() => {
        s.alarm = at;
      }),
    delete: op(() => {
      s.alarm = null;
    }),
  };
  return { s, storage, alarm };
};

/** Fakes of every port, each call logged by its name. */
const fakes = (more: Partial<JR.Ports> = {}) => {
  const log: Array<string> = [];
  const running = new Map<string, { timeoutMs: number }>();
  const note = <A>(name: string, a: A) =>
    Effect.sync(() => {
      log.push(name);
      return a;
    });
  const ports: JR.Ports = {
    containers: {
      start: (c) =>
        Effect.sync(() => {
          log.push(`start ${c.container} ${c.attempt}/${c.run} ${c.inactivityTimeoutMs}`);
          running.set(`${c.attempt}/${c.run}`, { timeoutMs: c.inactivityTimeoutMs });
          return JR.Did();
        }),
      stop: (attempt, run) =>
        Effect.sync(() => {
          log.push(`stop ${attempt}/${run}`);
          running.delete(`${attempt}/${run}`);
          return JR.Did();
        }),
      status: (attempt, run, timeoutMs) =>
        Effect.sync(() => {
          log.push(`status ${attempt}/${run}${timeoutMs === undefined ? "" : ` ${timeoutMs}`}`);
          return JR.Did(running.has(`${attempt}/${run}`));
        }),
      destroy: (attempt, run) =>
        Effect.sync(() => {
          log.push(`destroy ${attempt}/${run}`);
          running.delete(`${attempt}/${run}`);
          return JR.Did();
        }),
      destroyAttempt: (attempt) =>
        Effect.sync(() => {
          log.push(`destroy ${attempt}`);
          for (const k of running.keys()) if (k.startsWith(`${attempt}/`)) running.delete(k);
          return JR.Did();
        }),
    },
    slots: {
      acquire: (attempt) => note(`acquire ${attempt}`, JR.Did()),
      release: (attempt) => note(`release ${attempt}`, JR.Did()),
    },
    github: {
      readPr: () => note("readPr", JR.Did(pr)),
      updateBranch: (i) => note(`update ${i.ref} ${i.expectedOld}->${i.newSha}`, JR.Did()),
      branchSha: () => note("branchSha", JR.Unknown),
    },
    credentials: CREDENTIALS,
    deliver: (m) => note(`deliver ${m.attempt} ${toldOf(current?.job)}`, JR.Did()),
    handed: () => null,
    specOf: (job) => `spec of ${job.attempt}`,
    check: (_job, parts) =>
      note(`check ${parts.map((p) => p.name).join(",")}`, { _tag: "Output", output: "out" }),
    parts: {
      read: () => Effect.succeed(undefined),
      put: (key, _body, length) => note(`put ${M_key(key)} ${length}`, { sha256: "s" }),
      delete: (key) => note(`delete ${M_key(key)}`, undefined),
    },
    ...more,
  };
  return { log, running, ports };
};
const M_key = (k: M.PartKey) => `${k.attempt}/${k.run}/${k.name}/${k.seq}`;

const body: M.Body = { cancel: Effect.void };

const runOf = (job: R.Job | undefined) =>
  job !== undefined && "run" in job.phase ? (job.phase.run as number) : 0;

describe("the runner's object, from outside", () => {
  it.effect("makes every call an event of a machine that issues nothing, and does nothing", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const idle: O.Machine = {
        step: (job) => ({ job, effects: [] }),
        nextAlarm: R.nextAlarm,
        current: () => true,
        sent: R.sent,
      };
      const runner = yield* JR.make(m.storage, m.alarm, f.ports, idle);
      const caller = { attempt: 1, run: 1 };
      yield* runner.start(request());
      yield* runner.cancel("d");
      yield* runner.ack(1);
      yield* runner.prepared(1, 1, { _tag: "Conflict" });
      yield* runner.publisherFetched(1, 1);
      yield* runner.published(1, 1, { _tag: "Rejected", reason: "r" });
      expect((yield* runner.spec(caller))._tag).toBe("Refused");
      expect((yield* runner.upload(caller, "result.json", 2, body))._tag).toBe("Refused");
      expect((yield* runner.done(caller))._tag).toBe("Refused");
      expect(yield* runner.confirm({ key: "k", attempt: 1, ceiling: 0 })).toBe("stopped");
      yield* runner.alarm;
      expect(f.log).toEqual([]);
      expect(m.s).toMatchObject({ job: undefined, owed: [], alarm: null, box: undefined });
    }),
  );

  it.effect("runs a review: its container, its spec once, its files stored here, its result", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      expect(yield* runner.start(request())).toEqual({ _tag: "Accepted", acceptedAt: 0 });
      const caller = { attempt: 1, run: runOf(m.s.job) };
      const spec = yield* runner.spec(caller);
      expect(spec).toMatchObject({ _tag: "Spec", body: "spec of 1" });
      expect(yield* runner.spec(caller)).toMatchObject({ _tag: "Refused", status: 410 });
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Running:working" });
      // Another run, or another attempt, is not this job's running container.
      expect(yield* runner.spec({ attempt: 1, run: 9 })).toMatchObject({ status: 404 });
      yield* runner.upload(caller, "result.json", 2, body);
      yield* runner.upload(caller, "review.json", 3, body);
      yield* runner.done(caller);
      yield* runner.settled;
      expect(f.log).toEqual([
        "acquire 1",
        "readPr",
        `start jobbox 1/1 ${R.JOB_CEILING_MS}`,
        "put 1/1/result.json/0 2",
        "put 1/1/review.json/1 3",
        "check result.json,review.json",
        "stop 1/1",
        "status 1/1",
        "release 1",
        "deliver 1 out",
      ]);
      yield* runner.ack(1);
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Delivered" });
      // A week on, the job's stored output is deleted with its record.
      yield* TestClock.adjust(R.PURGE_AFTER_MS);
      yield* runner.alarm;
      expect(f.log.slice(-1)).toEqual(["release 1"]);
      expect(yield* runner.status).toBeUndefined();
    }),
  );

  it.effect(
    "starts a run again on the platform's later word that it never ran, while it boots; never after",
    () =>
      Effect.gen(function* () {
        const m = memory();
        const f = fakes();
        const runner = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* runner.start(request());
        yield* runner.settled;
        const starts = () => f.log.filter((l) => l.startsWith("start jobbox")).length;
        expect(starts()).toBe(1);
        // Another attempt's, or another run's: nothing.
        yield* runner.startRefused(2, 1);
        yield* runner.startRefused(1, 9);
        yield* runner.settled;
        expect(starts()).toBe(1);
        // The run's own, while it boots: started again.
        yield* runner.startRefused(1, 1);
        yield* runner.settled;
        expect(starts()).toBe(2);
        expect(yield* runner.status).toMatchObject({ state: "Running:booting" });
        // Once its spec is fetched, the run is up: a late word changes nothing.
        yield* runner.spec({ attempt: 1, run: 1 });
        yield* runner.startRefused(1, 1);
        yield* runner.settled;
        expect(starts()).toBe(2);
      }),
  );

  it.effect("delivers the files' refusal, and publishes nothing", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes({
        check: () =>
          Effect.succeed({
            _tag: "Failure",
            failure: "Invalid",
            reason: "result.json: no outcome",
          }),
      });
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request({ task: "fix" }));
      const caller = { attempt: 1, run: runOf(m.s.job) };
      yield* runner.spec(caller);
      yield* runner.settled;
      yield* runner.done(caller);
      yield* runner.settled;
      expect(f.log.filter((l) => l.startsWith("start") || l.startsWith("deliver"))).toEqual([
        `start jobbox 1/1 ${R.JOB_CEILING_MS}`,
        "deliver 1 Invalid",
      ]);
    }),
  );

  it.effect(
    "gives an agent's running JobBox run its token for the model proxy, until its revoke",
    () =>
      Effect.gen(function* () {
        const m = memory();
        const f = fakes({ specOf: (job, token) => `spec of ${job.attempt} with ${token}` });
        const runner = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* runner.start(request());
        const caller = { attempt: 1, run: runOf(m.s.job) };
        const spec = yield* runner.spec(caller);
        if (spec._tag !== "Spec") throw new Error(spec._tag);
        const token = spec.body.slice("spec of 1 with ".length);
        expect(token).toMatch(/^job_[A-Za-z0-9_-]{43}$/);
        const deadline = R.boxEndsAt(m.s.job as R.Job);
        expect(yield* runner.access(caller)).toEqual({
          token,
          running: true,
          deadline,
          provider: "anthropic",
          model: "claude-opus-5-5",
          // Nothing spent yet, as the attempt's proxy record says.
          spent: { generation: undefined, count: undefined },
        });
        // Its caps as its proxy record says: spent once calls refused for no credential reach the
        // bound; nothing said of a record that cannot be read, so its admission decides.
        for (let i = 0; i < NO_CREDENTIAL_MAX; i++)
          yield* runner.meter.answered(caller, "no-credential");
        expect((yield* runner.access(caller))?.spent).toEqual({
          generation: "credential",
          count: "credential",
        });
        const row = yield* m.storage.meter;
        yield* m.storage.putMeter({ attempt: 1, kept: { torn: true } } as never);
        expect((yield* runner.access(caller))?.spent).toBeUndefined();
        expect((yield* runner.access(caller))?.token).toBe(token);
        yield* m.storage.putMeter(row);
        // Only the running run calls: another run of the attempt does not, another attempt is none.
        expect((yield* runner.access({ attempt: 1, run: caller.run + 1 }))?.running).toBe(false);
        expect(yield* runner.access({ attempt: 2, run: caller.run })).toBeUndefined();
        // The run no longer calls once its time is up, though the alarm has not run.
        yield* TestClock.adjust(deadline - 1);
        expect((yield* runner.access(caller))?.running).toBe(true);
        yield* TestClock.adjust(1);
        expect((yield* runner.access(caller))?.running).toBe(false);
        // The job's end revokes it: the token is let go.
        yield* runner.alarm;
        expect(yield* runner.status).toMatchObject({ state: "Notifying" });
        expect(yield* m.storage.proxy).toBeUndefined();
        expect(yield* runner.access(caller)).toBeUndefined();
      }),
  );

  it.effect("keeps the attempt's token when its start is sent again", () =>
    Effect.gen(function* () {
      const m = memory();
      const tokens: Array<string | null> = [];
      let starts = 0;
      const base = fakes();
      const f = fakes({
        specOf: (_, token) => {
          tokens.push(token);
          return "spec";
        },
        // The first start's answer is lost: the start is sent again.
        containers: {
          ...base.ports.containers,
          start: (c) =>
            ++starts === 1 ? Effect.succeed(JR.Unknown) : base.ports.containers.start(c),
        },
      });
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request());
      yield* TestClock.adjust(R.TICK_MS * 4);
      yield* runner.alarm;
      expect(starts).toBeGreaterThan(1);
      expect(tokens.length).toBe(starts);
      expect(new Set(tokens).size).toBe(1);
      expect(tokens[0]).toMatch(/^job_/);
    }),
  );

  it.effect("gives a job without an agent no token, and its spec no API", () =>
    Effect.gen(function* () {
      const m = memory();
      const tokens: Array<string | null> = [];
      const f = fakes({
        specOf: (_, token) => {
          tokens.push(token);
          return "spec";
        },
      });
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request({ agent: false }));
      const caller = { attempt: 1, run: runOf(m.s.job) };
      expect((yield* runner.spec(caller))._tag).toBe("Spec");
      expect(tokens).toEqual([null]);
      expect(yield* m.storage.proxy).toBeUndefined();
      expect(yield* runner.access(caller)).toBeUndefined();
    }),
  );

  it.effect("rebases through the Publisher's reports, then moves the branch itself", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request({ task: "rebase" }));
      yield* runner.publisherFetched(1, 1);
      yield* runner.prepared(1, 1, { _tag: "Clean", created: "new0" });
      expect(f.log).toEqual([
        "acquire 1",
        "readPr",
        `start publisher 1/1 ${R.JOB_CEILING_MS}`,
        "stop 1/1",
        "status 1/1",
        "update refs/heads/feat a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0->new0",
        "release 1",
        "deliver 1 new0",
      ]);
    }),
  );

  it.effect("takes the Publisher's word that it has its spec only in a Publisher's phase", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request({ task: "fix" }));
      yield* runner.publisherFetched(1, 1);
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Running:booting" });
      // A fix's result is published by the Publisher, whose word counts in its phase.
      const caller = { attempt: 1, run: 1 };
      yield* runner.spec(caller);
      yield* runner.settled;
      yield* runner.done(caller);
      yield* runner.settled;
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Publishing:booting" });
      yield* runner.publisherFetched(1, 2);
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Publishing:working" });
    }),
  );

  it.effect("keeps a spec for the JobBox alone: a Publisher's start stores none", () =>
    Effect.gen(function* () {
      const m = memory();
      const runner = yield* JR.make(m.storage, m.alarm, fakes().ports);
      yield* runner.start(request({ task: "rebase" }));
      // The status names the digest of the request it holds, by which a requester cancels.
      expect([yield* runner.status, m.s.spec]).toEqual([
        { attempt: 1, digest: m.s.job?.digest, state: "Preparing:booting" },
        undefined,
      ]);
      expect(m.s.job?.digest).toMatch(/^[0-9a-f]{64}$/);
    }),
  );

  it.effect("takes a container it cannot tell about as nothing learned, not as stopped", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        containers: { ...f.ports.containers, status: () => Effect.succeed(JR.Unknown) },
      });
      yield* runner.start(request());
      yield* runner.spec({ attempt: 1, run: 1 });
      yield* runner.settled;
      yield* TestClock.adjust(R.TICK_MS);
      yield* runner.alarm;
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Running:working" });
    }),
  );

  it.effect("waits for the slots that did not answer, and refuses nothing for them", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        slots: { ...f.ports.slots, acquire: () => Effect.succeed(JR.Unknown) },
      });
      expect(yield* runner.start(request())).toEqual({
        _tag: "Refused",
        reason: "Accepting",
      });
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Accepting" });
    }),
  );

  it.effect("digests every field of the request", () =>
    Effect.gen(function* () {
      const base = yield* JR.digestOf(request());
      const changed: Array<Partial<J.Request>> = [
        { requesterTag: "other" },
        { installationId: 8 },
        { repoId: 43 },
        { requesterId: "w2" },
        { prNumber: 6 },
        { expectedHead: "head1" },
        { task: "fix" },
        { agent: false },
        { publishMode: "createOnly" },
      ];
      for (const more of changed)
        expect(yield* JR.digestOf(request(more)), JSON.stringify(more)).not.toBe(base);
    }),
  );

  it.effect("tells the requester a container the platform refused was not started", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        containers: { ...f.ports.containers, start: () => Effect.succeed(JR.DidNot()) },
      });
      yield* runner.start(request());
      expect(f.log.filter((l) => l.startsWith("deliver"))).toEqual(["deliver 1 NotStarted"]);
    }),
  );

  it.effect("refuses a start GitHub did not answer about, keeping nothing", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        github: { ...f.ports.github, readPr: () => Effect.succeed(JR.Unknown) },
      });
      expect(yield* runner.start(request())).toEqual({
        _tag: "Refused",
        reason: "GitHubUnavailable",
      });
      expect(f.log).toEqual(["acquire 1", "release 1"]);
      expect(m.s.job).toBe(undefined);
    }),
  );

  it.effect("answers the slots' confirm while its own start waits on them", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const asked: Array<string> = [];
      let runner: Effect.Success<ReturnType<typeof JR.make>> | undefined;
      const r = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        slots: {
          ...f.ports.slots,
          // The slots ask after an earlier attempt, and this one, before they grant the lease.
          acquire: () =>
            Effect.gen(function* () {
              const it = runner as NonNullable<typeof runner>;
              asked.push(yield* it.confirm({ key: "k", attempt: 0, ceiling: 0 }));
              asked.push(yield* it.confirm({ key: "k", attempt: 1, ceiling: 0 }));
              return JR.Did();
            }),
        },
      });
      runner = r;
      expect(yield* r.start(request())).toEqual({ _tag: "Accepted", acceptedAt: 0 });
      // The earlier attempt has no record: stopped. This one is accepting: a container of it may
      // yet start, so not stopped.
      expect(asked).toEqual(["stopped", "running"]);
      // Once its container runs, it says so from its record, touching nothing, asking nothing.
      f.log.length = 0;
      expect(yield* r.confirm({ key: "k", attempt: 1, ceiling: 0 })).toBe("running");
      expect(f.log).toEqual([]);
    }),
  );

  it.effect("refuses a start the slots have no room for", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        slots: { ...f.ports.slots, acquire: () => Effect.succeed(JR.DidNot()) },
      });
      expect(yield* runner.start(request())).toEqual({ _tag: "Refused", reason: "AtCapacity" });
    }),
  );

  it.effect("reads the branch again after a failed update, on the next tick", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        github: { ...f.ports.github, updateBranch: () => Effect.succeed(JR.DidNot()) },
      });
      yield* runner.start(request({ task: "rebase" }));
      yield* runner.publisherFetched(1, 1);
      yield* runner.prepared(1, 1, { _tag: "Clean", created: "new0" });
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Moving:waiting" });
    }),
  );

  it.effect("takes an update GitHub did not answer as nothing learned: it may still land", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        github: { ...f.ports.github, updateBranch: () => Effect.succeed(JR.Unknown) },
      });
      yield* runner.start(request({ task: "rebase" }));
      yield* runner.publisherFetched(1, 1);
      yield* runner.prepared(1, 1, { _tag: "Clean", created: "new0" });
      expect(m.s.job).toMatchObject({
        // The shell recorded the send: GitHub's silence leaves it unanswered.
        phase: { _tag: "Moving", awaiting: "updating", unanswered: [1] },
      });
    }),
  );

  it.effect("past the move's deadline tries no update; the last read at the old head is told", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        github: {
          ...f.ports.github,
          updateBranch: () => Effect.succeed(JR.DidNot()),
          branchSha: () => Effect.succeed(JR.Did("a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0")),
        },
      });
      yield* runner.start(request({ task: "rebase" }));
      yield* runner.publisherFetched(1, 1);
      yield* runner.prepared(1, 1, { _tag: "Clean", created: "new0" });
      yield* TestClock.adjust(R.MOVE_MS);
      yield* runner.alarm;
      expect(f.log.at(-1)).toBe("deliver 1 MoveFailed");
    }),
  );

  it.effect("gives up on a delivery that fails past a day, at once", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const begun = yield* Deferred.make<void>();
      let from: number | undefined;
      // The requester never answers until a day has passed, then refuses: no call is waited for
      // longer than `PORT_MS`, so the day passes over calls tried again.
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        deliver: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(begun, undefined);
            const now = yield* Clock.currentTimeMillis;
            from ??= now;
            if (now <= from + R.NOTIFY_FOR_MS) return yield* Effect.never;
            return JR.DidNot();
          }),
      });
      yield* runner.start(request());
      const caller = { attempt: 1, run: runOf(m.s.job) };
      yield* runner.spec(caller);
      yield* runner.settled;
      const done = yield* Effect.forkChild(runner.done(caller));
      // The result is taken, and its delivery begun, before the day passes.
      yield* Deferred.await(begun);
      for (let i = 0; i < 20 && done.pollUnsafe() === undefined; i++)
        yield* TestClock.adjust(JR.PORT_MS);
      yield* Fiber.join(done);
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Notifying" });
      yield* TestClock.adjust(R.NOTIFY_FOR_MS);
      m.s.alarm = null;
      yield* runner.alarm;
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Undeliverable" });
    }),
  );

  it.effect("confirms an earlier attempt stopped, and a run it cannot tell about running", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      let known = true;
      const runner = yield* JR.make(m.storage, m.alarm, {
        ...f.ports,
        containers: {
          ...f.ports.containers,
          status: (a, r, t) =>
            known ? f.ports.containers.status(a, r, t) : Effect.succeed(JR.Unknown),
        },
      });
      yield* runner.start(request());
      expect(yield* runner.confirm({ key: "k", attempt: 0, ceiling: 0 })).toBe("stopped");
      known = false;
      expect(yield* runner.confirm({ key: "k", attempt: 1, ceiling: 0 })).toBe("running");
    }),
  );

  it.effect("past the lease's ceiling, destroys the containers before reading its storage", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      let broken = false;
      const storage: JR.Storage = {
        ...m.storage,
        job: Effect.suspend(() => (broken ? Effect.die("broken") : m.storage.job)),
      };
      const runner = yield* JR.make(storage, m.alarm, f.ports);
      yield* runner.start(request());
      f.log.length = 0;
      const lease = { key: "k", attempt: 1, ceiling: 1_000 };
      // Within its ceiling, a reconcile only confirms, from the record alone.
      expect(yield* runner.reconcile(lease)).toBe("running");
      expect(f.log).toEqual([]);
      // At its ceiling, still within it.
      yield* TestClock.adjust(1_000);
      expect(yield* runner.reconcile(lease)).toBe("running");
      f.log.length = 0;
      yield* TestClock.adjust(1);
      broken = true;
      // Past it, with its storage broken, it still stops what it runs.
      expect((yield* Effect.exit(runner.reconcile(lease)))._tag).toBe("Failure");
      expect(f.log).toEqual(["destroy 1"]);
      expect(f.running.size).toBe(0);
      yield* runner.destroy({ ...lease, attempt: 2 });
      expect(f.log).toEqual(["destroy 1", "destroy 2"]);
    }),
  );

  // What is served once is served once, and its serving is one commit with the machine's event.
  it.effect("serves the spec, marks it served and takes its event in one commit, or none", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      let crash = false;
      const storage: JR.Storage = {
        ...m.storage,
        transaction: (e) =>
          m.storage.transaction(
            Effect.andThen(e, (a) =>
              crash ? Effect.die("evicted before it commits") : Effect.succeed(a),
            ),
          ),
      };
      yield* Effect.andThen(JR.make(storage, m.alarm, f.ports), (r) => r.start(request()));
      const caller = { attempt: 1, run: runOf(m.s.job) };
      const first = yield* JR.make(storage, m.alarm, f.ports);
      crash = true;
      expect((yield* Effect.exit(first.spec(caller)))._tag).toBe("Failure");
      crash = false;
      // None of it committed: the spec is there, unserved, and the run still boots.
      expect(m.s.spec).toBe("spec of 1");
      expect(m.s.box?.specServed ?? false).toBe(false);
      expect(R.stateOf(m.s.job as R.Job)).toBe("Running:booting");
      const again = yield* JR.make(storage, m.alarm, f.ports);
      expect(yield* again.spec(caller)).toMatchObject({ _tag: "Spec", body: "spec of 1" });
      expect(yield* again.status).toMatchObject({ attempt: 1, state: "Running:working" });
    }),
  );

  it.effect("serves the spec once, whatever is written of it after, or sent again", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request());
      const job = m.s.job as R.Job;
      const caller = { attempt: 1, run: runOf(job) };
      expect(yield* runner.spec(caller)).toMatchObject({ _tag: "Spec" });
      // A start of the run recorded again writes nothing: its spec was served.
      const start = {
        _tag: "StartContainer",
        attempt: 1,
        run: caller.run,
        container: "jobbox",
        inactivityTimeoutMs: R.JOB_CEILING_MS,
      } as const;
      yield* JR.world(f.ports, m.storage).record?.(start, job) ?? Effect.void;
      expect(m.s.spec).toBeUndefined();
      // And a spec stored however it was is not served again.
      m.s.spec = "spec of 1";
      expect(yield* runner.spec(caller)).toMatchObject({ _tag: "Refused", status: 410 });
    }),
  );

  // Every call is judged against the attempt and run it names, as it is taken.
  it.effect("takes a Publisher's word it has its spec only in a Publisher's phase", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request());
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Running:booting" });
      yield* runner.publisherFetched(1, runOf(m.s.job));
      expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Running:booting" });
    }),
  );

  it.effect(
    "checks a run's files once: done asked again once the machine moved on checks none",
    () =>
      Effect.gen(function* () {
        const m = memory();
        const f = fakes();
        const runner = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* runner.start(request());
        const caller = { attempt: 1, run: runOf(m.s.job) };
        yield* runner.spec(caller);
        yield* runner.settled;
        yield* runner.upload(caller, "result.json", 2, body);
        expect(yield* runner.done(caller)).toMatchObject({ _tag: "Done" });
        yield* runner.settled;
        yield* runner.ack(1);
        expect(yield* runner.status).toMatchObject({ attempt: 1, state: "Delivered" });
        expect(yield* runner.done(caller)).toMatchObject({ _tag: "Done" });
        expect(f.log.filter((l) => l.startsWith("check"))).toEqual(["check result.json"]);
      }),
  );

  it.effect("sends no start owed past its boot deadline, whatever call runs what is owed", () =>
    Effect.gen(function* () {
      const m = memory();
      // The first start answers nothing: it stays owed, to be tried again.
      let starts = 0;
      const f = fakes({
        containers: {
          ...fakes().ports.containers,
          start: () =>
            Effect.sync(() => {
              starts++;
              return JR.Unknown;
            }),
        },
      });
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request());
      expect(starts).toBe(1);
      expect(m.s.owed.map((o) => o.command._tag)).toContain("StartContainer");
      // Past the boot deadline, a start asked again, not the alarm, runs what is owed first.
      yield* TestClock.adjust(R.BOOT_MS);
      yield* runner.start(request());
      expect(starts).toBe(1);
    }),
  );

  it.effect(
    "sends no PR read owed past the start's staleness, whatever call runs what is owed",
    () =>
      Effect.gen(function* () {
        const m = memory();
        // The read dies as it is made, as with an eviction: it stays owed, to be tried again.
        let reads = 0;
        const f = fakes({
          github: {
            ...fakes().ports.github,
            readPr: () =>
              Effect.suspend(() => {
                reads++;
                return Effect.die("evicted as it read");
              }),
          },
        });
        const runner = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* Effect.exit(runner.start(request()));
        expect(reads).toBe(1);
        expect(m.s.owed.map((o) => o.command._tag)).toContain("ReadPr");
        // Past the start's staleness, a call the record does not take runs what is owed: a
        // cancel, which moves nothing while it accepts.
        yield* TestClock.adjust(R.STALE_MS);
        yield* runner.cancel(yield* JR.digestOf(request()));
        expect(reads).toBe(1);
      }),
  );

  it.effect("done answers what the machine recorded, wherever the run's deadline falls", () =>
    Effect.gen(function* () {
      // The deadline one before, at, or one after done is asked; or crossed while its files are
      // checked, by 0, 1 or 2 ms more than was left.
      const cases = [
        ...[-1, 0, 1].map((at) => ({ at, during: 0 })),
        ...[0, 1, 2].map((more) => ({ at: -1, during: 1 + more })),
      ];
      for (const { at, during } of cases) {
        const m = memory();
        const f = fakes({
          check: () =>
            Effect.andThen(
              TestClock.adjust(during),
              Effect.succeed<R.Result>({ _tag: "Output", output: "out" }),
            ),
        });
        const runner = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* runner.start(request());
        const caller = { attempt: 1, run: runOf(m.s.job) };
        yield* runner.spec(caller);
        yield* runner.settled;
        const fetched = m.s.job?.phase as { deadline: number };
        const now = yield* Clock.currentTimeMillis;
        yield* TestClock.adjust(fetched.deadline - now + at);
        const answer = yield* runner.done(caller);
        const p = m.s.job?.phase as { ending?: R.Result; result?: R.Result } | undefined;
        const took = (p?.ending ?? p?.result)?._tag === "Output";
        const label = `deadline ${at >= 0 ? "+" : ""}${at}, crossed ${during} ms into the check`;
        expect(answer._tag === "Done", label).toBe(took);
        expect(yield* runner.done(caller), `${label}, asked again`).toEqual(answer);
      }
    }),
  );

  it.effect(
    "tells the slots an attempt's containers are destroyed only when the platform did",
    () =>
      Effect.gen(function* () {
        const lease = { key: "k", attempt: 1, ceiling: 0 };
        for (const [answer, done] of [
          [JR.Did(), true],
          [JR.DidNot(), false],
          [JR.Unknown, false],
        ] as const) {
          const m = memory();
          const f = fakes({
            containers: {
              ...fakes().ports.containers,
              destroyAttempt: () => Effect.succeed(answer),
            },
          });
          const runner = yield* JR.make(m.storage, m.alarm, f.ports);
          const exit = yield* Effect.exit(runner.destroy(lease));
          expect(exit._tag === "Success", answer._tag).toBe(done);
        }
      }),
  );

  // "Stopped" only from a record of the attempt that owes no start and no run.
  it.effect(
    "is not stopped while a later phase may still start, and starts none past its ceiling",
    () =>
      Effect.gen(function* () {
        const m = memory();
        // Its container stops only when it is told to, and its stop is seen only once it is.
        let up = false;
        const f = fakes({
          containers: {
            start: () =>
              Effect.sync(() => {
                up = true;
                return JR.Did();
              }),
            stop: () => Effect.succeed(JR.Did()),
            status: () => Effect.sync(() => JR.Did(up)),
            destroy: () =>
              Effect.sync(() => {
                up = false;
                return JR.Did();
              }),
            destroyAttempt: () =>
              Effect.sync(() => {
                up = false;
                return JR.Did();
              }),
          },
        });
        const runner = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* runner.start(request({ task: "fix" }));
        const caller = { attempt: 1, run: runOf(m.s.job) };
        yield* runner.spec(caller);
        yield* runner.settled;
        yield* TestClock.adjust(R.RUN_MS - 1_000);
        yield* runner.upload(caller, "result.json", 2, body);
        yield* runner.done(caller);
        yield* runner.settled;
        // Its result in, its run not yet confirmed stopped: a Publisher may follow.
        expect(yield* runner.status).toMatchObject({ state: "Running:ending" });
        const lease = { key: "k", attempt: 1, ceiling: 0 };
        expect(yield* runner.reconcile(lease)).toBe("running");
        // Its stop seen only past the job's ceiling: no Publisher starts, and the job ends.
        yield* TestClock.adjust(R.JOB_CEILING_MS);
        up = false;
        for (let i = 0; i < 5; i++) yield* runner.alarm;
        expect(up).toBe(false);
        expect(m.s.job?.phase).toMatchObject({
          result: { _tag: "Failure", failure: "DeadlineExceeded" },
        });
        expect(yield* runner.confirm(lease)).toBe("stopped");
      }),
  );

  it.effect(
    "a done evicted while its files were checked, asked again past the deadline, is refused, kept, and not checked again",
    () =>
      Effect.gen(function* () {
        const m = memory();
        let checks = 0;
        const f = fakes({
          check: () =>
            Effect.andThen(
              Effect.sync(() => checks++),
              Effect.never,
            ),
        });
        const first = yield* JR.make(m.storage, m.alarm, f.ports);
        yield* first.start(request());
        const caller = { attempt: 1, run: runOf(m.s.job) };
        yield* first.spec(caller);
        yield* first.settled;
        // Done is fixed, and the instance is evicted while its files are checked.
        const checking = yield* Effect.forkChild(first.done(caller));
        for (let i = 0; i < 50 && checks === 0; i++) yield* Effect.yieldNow;
        expect(checks).toBe(1);
        yield* Fiber.interrupt(checking);
        const deadline = ((m.s.job as R.Job).phase as { deadline: number }).deadline;
        yield* TestClock.setTime(deadline);
        const second = yield* JR.make(m.storage, m.alarm, f.ports);
        const answer = yield* second.done(caller);
        expect(answer).toMatchObject({ _tag: "Refused", status: 410 });
        expect(checks).toBe(1);
        expect(m.s.box?.answered).toEqual(answer);
      }),
  );

  it.effect(
    "done reads the clock once: what it answers is what the machine took, each ms apart",
    () =>
      Effect.gen(function* () {
        for (const at of [-3, -2, -1, 0]) {
          const m = memory();
          const f = fakes();
          const runner = yield* JR.make(m.storage, m.alarm, f.ports);
          yield* runner.start(request());
          const caller = { attempt: 1, run: runOf(m.s.job) };
          yield* runner.spec(caller);
          yield* runner.settled;
          const deadline = ((m.s.job as R.Job).phase as { deadline: number }).deadline;
          yield* TestClock.setTime(deadline + at);
          // A clock a millisecond on at every read: a transaction that read it twice would judge
          // the deadline at two times.
          const clock = yield* Clock.Clock;
          let t = deadline + at;
          const stepping: Clock.Clock = {
            ...clock,
            currentTimeMillisUnsafe: () => t++,
            currentTimeMillis: Effect.sync(() => t++),
          };
          const answer = yield* Effect.provideService(runner.done(caller), Clock.Clock, stepping);
          const p = m.s.job?.phase as { ending?: R.Result; result?: R.Result } | undefined;
          const took = (p?.ending ?? p?.result)?._tag === "Output";
          expect(answer._tag === "Done", `deadline ${at}`).toBe(took);
        }
      }),
  );

  it.effect("a check of a run's files that fails is checked again by the next done", () =>
    Effect.gen(function* () {
      const m = memory();
      let checks = 0;
      const f = fakes({
        check: () =>
          Effect.suspend(() =>
            ++checks === 1
              ? Effect.die("the check failed")
              : Effect.succeed<R.Result>({ _tag: "Output", output: "out" }),
          ),
      });
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request());
      const caller = { attempt: 1, run: runOf(m.s.job) };
      yield* runner.spec(caller);
      yield* runner.settled;
      expect((yield* Effect.exit(runner.done(caller)))._tag).toBe("Failure");
      expect((yield* runner.done(caller))._tag).toBe("Done");
      expect(checks).toBe(2);
    }),
  );

  it.effect("a start of anything but a request is refused: nothing is stored, nothing asked", () =>
    Effect.gen(function* () {
      const m = memory();
      const f = fakes();
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      const { params: _, ...noParams } = request() as Extract<J.Request, { task: "review" }>;
      const exit = yield* Effect.exit(runner.start(noParams));
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") expect(String(exit.cause)).toContain("InvalidRequest");
      expect(m.s.job).toBeUndefined();
      expect(m.s.owed).toEqual([]);
      expect(f.log).toEqual([]);
    }),
  );

  // The reviewer's round-3 test of R3-F3, as written.
  it.effect("R3-F3: concurrent done() calls do not clobber box.answered with 410 PAST", () =>
    Effect.gen(function* () {
      const m = memory();
      let checks = 0;
      const d1 = yield* Deferred.make<void>();
      const d2 = yield* Deferred.make<void>();
      const f = fakes({
        check: () =>
          Effect.gen(function* () {
            const n = ++checks;
            if (n === 1) yield* Deferred.await(d1);
            if (n === 2) yield* Deferred.await(d2);
            return { _tag: "Output", output: "ok" } as const;
          }),
      });
      const runner = yield* JR.make(m.storage, m.alarm, f.ports);
      yield* runner.start(request());
      const caller = { attempt: 1, run: runOf(m.s.job) };
      yield* runner.spec(caller);
      yield* runner.settled;
      const f1 = yield* Effect.forkChild(runner.done(caller));
      const f2 = yield* Effect.forkChild(runner.done(caller));
      for (let i = 0; i < 20 && checks < 2; i++) yield* Effect.yieldNow;
      yield* Deferred.succeed(d1, undefined);
      const a1 = yield* Fiber.join(f1);
      yield* Deferred.succeed(d2, undefined);
      const a2 = yield* Fiber.join(f2);
      const a3 = yield* runner.done(caller);
      expect(a1._tag).toBe("Done");
      expect(a2).toEqual(a1);
      expect(a3).toEqual(a1);
      expect(m.s.box?.answered).toEqual(a1);
    }),
  );

  // The reviewer's round-4 test of R4-F1, as written.
  it.effect(
    "R4-F1: concurrent done() does not clobber box.answered when Call 1's post-commit drain fails",
    () =>
      Effect.gen(function* () {
        const m = memory();
        let checks = 0;
        const holdCheck1 = yield* Deferred.make<void>();
        const holdSweep2 = yield* Deferred.make<void>();
        const baseTxn = m.storage.transaction;
        let trackingDone = false;
        let doneTxns = 0;
        let failDrain = false;
        const storage: JR.Storage = {
          ...m.storage,
          transaction: (e) =>
            Effect.suspend(() => {
              if (trackingDone) {
                const n = ++doneTxns;
                // 1: Call 1 Txn 1, 2: Call 1 sweep, 3: Call 2 Txn 1,
                // 4: Call 2 sweep (hold), 5: Call 1 Txn 2 (commits Done), 6: Call 1 drain (fail)
                if (n === 4) return Effect.andThen(Deferred.await(holdSweep2), baseTxn(e));
                if (n === 6 && failDrain) return Effect.fail("sqlite busy in drain" as never);
              }
              return baseTxn(e);
            }),
        };
        const f = fakes({
          check: () =>
            Effect.gen(function* () {
              if (++checks === 1) yield* Deferred.await(holdCheck1);
              return { _tag: "Output", output: "ok" } as const;
            }),
        });
        const runner = yield* JR.make(storage, m.alarm, f.ports);
        yield* runner.start(request());
        const caller = { attempt: 1, run: runOf(m.s.job) };
        yield* runner.spec(caller);
        yield* runner.settled;
        trackingDone = true;
        failDrain = true;
        const f1 = yield* Effect.forkChild(Effect.exit(runner.done(caller)));
        for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
        const f2 = yield* Effect.forkChild(Effect.exit(runner.done(caller)));
        for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
        yield* Deferred.succeed(holdCheck1, undefined);
        yield* Fiber.join(f1);
        failDrain = false;
        yield* Deferred.succeed(holdSweep2, undefined);
        const e2 = yield* Fiber.join(f2);
        const a3 = yield* runner.done(caller);
        expect(e2._tag === "Success" && e2.value._tag === "Done").toBe(true);
        expect(a3._tag).toBe("Done");
        expect(m.s.box?.answered?._tag).toBe("Done");
      }),
  );
});
