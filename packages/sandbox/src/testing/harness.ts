// The runner's object over storage in memory, with its custody, its owed commands and its alarm to
// read, and credentials whose mints and revokes a test answers: for the sandbox's tests and a
// requester's (`@mergeloop/sandbox/testing`).

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type * as C from "../custody.ts";
import type * as G from "../grants.ts";
import * as JR from "../JobRunner.ts";
import type * as J from "../job.ts";
import type * as M from "../mailbox.ts";
import type * as Meter from "../meter.ts";
import type * as P from "../proxyToken.ts";
import type * as O from "../RunnerObject.ts";
import type * as R from "../runner.ts";

/** A storage's custody and proxy token, in memory. */
export const custodyStore = () => {
  let ledger: C.Ledger | undefined;
  let proxy: P.Held | undefined;
  let budget: G.Spent | undefined;
  let meter: Meter.Row | undefined;
  return {
    meter: Effect.sync(() => meter),
    putMeter: (m: Meter.Row | undefined) =>
      Effect.sync(() => {
        meter = m;
      }),
    custody: Effect.sync(() => ledger),
    putCustody: (l: C.Ledger) =>
      Effect.sync(() => {
        ledger = l;
      }),
    budget: Effect.sync(() => budget),
    putBudget: (b: G.Spent | undefined) =>
      Effect.sync(() => {
        budget = b;
      }),
    proxy: Effect.sync(() => proxy),
    putProxy: (h: P.Held | undefined) =>
      Effect.sync(() => {
        proxy = h;
      }),
  };
};

export const PR: J.Pr = {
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

export interface Answers {
  /** What a mint of a run's `credential` answers; else a fake token, good for an hour. */
  readonly mint?: (
    credential: C.Credential,
    n: number,
  ) => Effect.Effect<JR.Answer<JR.Minted, undefined>> | undefined;
  /** What a mint of a stretch's token answers; else a fake token, good for an hour. */
  readonly mintStretch?: (
    stretch: C.Stretch,
    n: number,
  ) => Effect.Effect<JR.Answer<JR.Minted, undefined>> | undefined;
  readonly revoke?: (token: string) => Effect.Effect<JR.Answer> | undefined;
  /** Runs around every transaction, inside its lock. */
  readonly around?: <A, E>(e: Effect.Effect<A, E>) => Effect.Effect<A, E>;
}

export const harness = (answers: Answers = {}) => {
  const s = {
    job: undefined as R.Job | undefined,
    owed: [] as Array<O.Owed>,
    nextId: 1,
    last: 0,
    alarm: null as number | null,
    box: undefined as M.Box | undefined,
    spec: undefined as string | undefined,
  };
  const cs = custodyStore();
  let inTransaction = false;
  /** Every read of custody made outside a transaction. */
  const outside: Array<string> = [];
  const lock = Semaphore.makeUnsafe(1);
  const op = <A>(f: () => A) => Effect.andThen(Effect.yieldNow, Effect.sync(f));
  const storage: JR.Storage = {
    job: op(() => s.job),
    putJob: (job) =>
      op(() => {
        s.job = job;
      }),
    owed: op(() => [...s.owed]),
    owe: (commands, at, tries = 0) =>
      op(() => {
        for (const command of commands) s.owed.push({ id: s.nextId++, command, at, tries });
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
    // As the object's rows purge: the record and box of that attempt or an earlier one, with its
    // proxy token, the proxy's record of it and its budgets; never custody, which outlives them.
    purge: (attempt) =>
      Effect.gen(function* () {
        yield* op(() => {
          if (s.job !== undefined && s.job.attempt <= attempt) s.job = undefined;
          if (s.box !== undefined && s.box.attempt <= attempt) s.box = undefined;
          if (s.job === undefined) s.spec = undefined;
        });
        const held = yield* cs.proxy;
        if (held !== undefined && held.attempt <= attempt) yield* cs.putProxy(undefined);
        const metered = yield* cs.meter;
        if (metered !== undefined && metered.attempt <= attempt) yield* cs.putMeter(undefined);
        const spent = yield* cs.budget;
        if (spent !== undefined && spent.attempt <= attempt) yield* cs.putBudget(undefined);
      }),
    spec: op(() => s.spec),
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
    custody: Effect.suspend(() => {
      if (!inTransaction) outside.push("custody");
      return cs.custody;
    }),
    putCustody: cs.putCustody,
    proxy: cs.proxy,
    budget: cs.budget,
    putBudget: cs.putBudget,
    putProxy: cs.putProxy,
    meter: cs.meter,
    putMeter: cs.putMeter,
    transaction: (e) =>
      Semaphore.withPermit(
        lock,
        Effect.suspend(() => {
          inTransaction = true;
          const saved = { ...s, owed: [...s.owed] };
          const body = answers.around === undefined ? e : answers.around(e);
          return Effect.onExit(body, (exit) =>
            Effect.sync(() => {
              inTransaction = false;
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
  // A run's tokens and a stretch's, each numbered and listed on their own: `fake-<need>-<n>`.
  const minted: Array<string> = [];
  const revoked: Array<string> = [];
  const stretchMinted: Array<string> = [];
  const stretchRevoked: Array<string> = [];
  const started: Array<string> = [];
  let n = 0;
  let m = 0;
  const isStretch = (need: C.Need): need is C.Stretch => need !== "read" && need !== "write";
  const ports: JR.Ports = {
    containers: {
      start: (c) =>
        Effect.sync(() => {
          started.push(`${c.container} ${c.attempt}/${c.run}`);
          return JR.Did();
        }),
      stop: () => Effect.succeed(JR.Did()),
      status: () => Effect.succeed(JR.Did(false)),
      destroy: () => Effect.succeed(JR.Did()),
      destroyAttempt: () => Effect.succeed(JR.Did()),
    },
    slots: {
      acquire: () => Effect.succeed(JR.Did()),
      release: () => Effect.succeed(JR.Did()),
    },
    github: {
      readPr: () => Effect.succeed(JR.Did(PR)),
      updateBranch: () => Effect.succeed(JR.Did()),
      branchSha: () => Effect.succeed(JR.Did(PR.headSha)),
    },
    credentials: {
      mint: (need) =>
        Effect.suspend(() => {
          const stretch = isStretch(need);
          const i = stretch ? ++m : ++n;
          const given = stretch ? answers.mintStretch?.(need, i) : answers.mint?.(need, i);
          const minting =
            given ??
            Effect.map(Clock.currentTimeMillis, (now) =>
              JR.Did<JR.Minted>({ token: `fake-${need}-${i}`, expiresAt: now + 3_600_000 }),
            );
          return Effect.tap(minting, (a) =>
            Effect.sync(() => {
              if (a._tag === "Did") (stretch ? stretchMinted : minted).push(a.value.token);
            }),
          );
        }),
      revoke: (token) =>
        Effect.suspend(() => {
          const given = answers.revoke?.(token) ?? Effect.succeed(JR.Did());
          return Effect.tap(given, (a) =>
            Effect.sync(() => {
              if (a._tag !== "Did") return;
              (stretchMinted.includes(token) ? stretchRevoked : revoked).push(token);
            }),
          );
        }),
    },
    deliver: () => Effect.succeed(JR.Did()),
    handed: () => null,
    specOf: (job) => `spec of ${job.attempt}`,
    check: () => Effect.succeed({ _tag: "Output", output: "ok" }),
    parts: {
      read: () => Effect.succeed(undefined),
      put: () => Effect.succeed({ sha256: "0".repeat(64) }),
      delete: () => Effect.void,
    },
  };
  /** The Revoke commands owed. */
  const revokesOwed = () => s.owed.filter((o) => o.command._tag === "Revoke");
  return {
    s,
    storage,
    alarm,
    ports,
    minted,
    revoked,
    stretchMinted,
    stretchRevoked,
    started,
    outside,
    revokesOwed,
  };
};

/** Lets the fibers a test released run to their next wait. */
export const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
});
