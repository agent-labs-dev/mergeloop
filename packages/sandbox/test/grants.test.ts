// The gate's grant and budgets, as the runner answers them: a token only as the run's custody says,
// only while that run is the live one, the attempt's external requests counted in the same step,
// and its response bytes and denials bounded.
import { describe, expect, it } from "@effect/vitest";
import { Budgets, Gate, Send } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import { TestClock } from "effect/testing";
import * as C from "../src/custody.ts";
import * as G from "../src/grants.ts";
import * as JR from "../src/JobRunner.ts";
import * as R from "../src/runner.ts";
import { harness, requestOf } from "../src/testing.ts";

const caller = { attempt: 1, run: 1 };

/** The job's props on `host`, as the platform binds them to its JobBox's intercept. */
const propsOn = (job: R.Job, host: string) => ({
  ...C.propsOf(
    job,
    {
      _tag: "StartContainer",
      attempt: 1,
      run: 1,
      container: "jobbox",
      inactivityTimeoutMs: 1,
    },
    "fake-runner-key",
  ),
  host,
});
const fetchOf = (job: R.Job) =>
  Gate.decide(propsOn(job, "github.com"), {
    method: "GET",
    url: "https://github.com/o/r.git/info/refs?service=git-upload-pack",
    headers: [],
  });
const npmOf = (job: R.Job) =>
  Gate.decide(propsOn(job, "registry.npmjs.org"), {
    method: "GET",
    url: "https://registry.npmjs.org/effect",
    headers: [],
  });
const specOf = (job: R.Job) =>
  Gate.decide(propsOn(job, "job.mergeloop.internal"), {
    method: "GET",
    url: "http://job.mergeloop.internal/jobs/self/spec",
    headers: [],
  });

/** A fix's JobBox started, its read token in custody, and the runner over it. */
const started = Effect.gen(function* () {
  const h = harness();
  const runner = yield* JR.make(h.storage, h.alarm, h.ports);
  yield* runner.start(requestOf("fix"));
  return { h, runner, job: h.s.job as R.Job };
});

describe("the gate's grant", () => {
  it.effect("injects the run's token for a request its window opens, and counts it", () =>
    Effect.gen(function* () {
      const { h, runner, job } = yield* started;
      const calls = h.minted.length + h.revoked.length + h.started.length;
      const fetch = fetchOf(job);
      expect(fetch).toMatchObject({ _tag: "Allow", credential: "read" });
      expect(yield* runner.grant(caller, fetch, true)).toEqual({
        _tag: "Inject",
        credential: "read",
        token: "fake-read-1",
      });
      expect((yield* h.storage.budget)?.requests).toBe(1);
      // An internal request goes on with no token, and is not counted.
      expect(yield* runner.grant(caller, specOf(job), false)).toEqual({ _tag: "Pass" });
      expect((yield* h.storage.budget)?.requests).toBe(1);
      // It asked no port: its answer is the record's alone.
      expect(h.minted.length + h.revoked.length + h.started.length).toBe(calls);
    }),
  );

  it.effect("gives no token to a run with no custody, or one no longer live", () =>
    Effect.gen(function* () {
      const { h, runner, job } = yield* started;
      expect(yield* runner.grant({ attempt: 1, run: 2 }, fetchOf(job), true)).toEqual({
        _tag: "Refused",
      });
      expect(yield* runner.grant({ attempt: 2, run: 1 }, fetchOf(job), true)).toEqual({
        _tag: "Refused",
      });
      // Its report: the run is no longer live, and no window of it gives its token.
      yield* runner.spec(caller);
      yield* runner.done(caller);
      expect((yield* runner.grant(caller, fetchOf(job), true))._tag).not.toBe("Inject");
      void h;
    }),
  );
});

describe("the budgets", () => {
  const ledger = (job: R.Job) => {
    const pending = C.minted(C.EMPTY, caller, "read", { token: "fake-read", expiresAt: 9e15 });
    return C.started(
      pending,
      job,
      { _tag: "StartContainer", attempt: 1, run: 1, container: "jobbox", inactivityTimeoutMs: 1 },
      0,
    );
  };

  it.effect("refuse an external request past the attempt's budget, and count it not", () =>
    Effect.gen(function* () {
      const { job } = yield* started;
      const full = { ...G.none(1), requests: Budgets.EXTERNAL_REQUESTS };
      const g = G.grant(ledger(job), full, caller, true, fetchOf(job), true, 0);
      expect(g.grant).toEqual({ _tag: "OverBudget" });
      expect(g.spent.requests).toBe(Budgets.EXTERNAL_REQUESTS);
      const below = { ...full, requests: Budgets.EXTERNAL_REQUESTS - 1 };
      expect(G.grant(ledger(job), below, caller, true, fetchOf(job), true, 0).spent.requests).toBe(
        Budgets.EXTERNAL_REQUESTS,
      );
    }),
  );

  it.effect("refuse a run no longer live everything, a token or none, and change nothing", () =>
    Effect.gen(function* () {
      const { job } = yield* started;
      const open = G.grant(ledger(job), G.none(1), caller, true, fetchOf(job), true, 0);
      expect(open.grant).toMatchObject({ _tag: "Inject" });
      for (const decision of [fetchOf(job), npmOf(job)]) {
        const l = ledger(job);
        const spent = G.none(1);
        const gone = G.grant(l, spent, caller, false, decision, true, 0);
        expect(gone).toEqual({ ledger: l, spent, grant: { _tag: "Refused" } });
      }
      // A request the gate denies is refused, internal or not.
      const denied = Gate.decide(propsOn(job, "job.mergeloop.internal"), {
        method: "GET",
        url: "http://job.mergeloop.internal/jobs/other",
        headers: [],
      });
      expect(denied._tag).toBe("Deny");
      expect(G.grant(ledger(job), G.none(1), caller, false, denied, false, 0).grant).toEqual({
        _tag: "Refused",
      });
      // What it asks of an internal host with no token goes on, and changes nothing.
      const l = ledger(job);
      const spent = { ...G.none(1), requests: Budgets.EXTERNAL_REQUESTS };
      expect(G.grant(l, spent, caller, false, specOf(job), false, 0)).toEqual({
        ledger: l,
        spent,
        grant: { _tag: "Pass" },
      });
      // Live is the record's live run, of the caller's attempt and run, within its deadlines.
      expect(C.isLive(job, caller, 0)).toBe(true);
      expect(C.isLive(job, { attempt: 1, run: 2 }, 0)).toBe(false);
      expect(C.isLive(job, { attempt: 2, run: 1 }, 0)).toBe(false);
      expect(C.isLive(job, caller, R.BOOT_MS)).toBe(false);
      // Nor once it has reported: its result is in.
      if (job.phase._tag !== "Running") throw new Error(job.phase._tag);
      const reported = {
        ...job,
        phase: { ...job.phase, ending: { _tag: "Output", output: "ok" } },
      };
      expect(C.isLive(reported as R.Job, caller, 0)).toBe(false);
    }),
  );

  it.effect(
    "pass a live run's request that needs no token once its tokens are let go, and give it none",
    () =>
      Effect.gen(function* () {
        const { job } = yield* started;
        // Its read window closed and its token revoked: custody keeps nothing of the run.
        const spec = G.grant(C.EMPTY, G.none(1), caller, true, specOf(job), false, 0);
        expect(spec).toEqual({ ledger: C.EMPTY, spent: G.none(1), grant: { _tag: "Pass" } });
        const npm = G.grant(C.EMPTY, G.none(1), caller, true, npmOf(job), true, 0);
        expect([npm.grant, npm.spent.requests]).toEqual([{ _tag: "Pass" }, 1]);
        // Refused by custody: it does not go out, and is not counted as one that did.
        const refused = G.grant(C.EMPTY, G.none(1), caller, true, fetchOf(job), true, 0);
        expect([refused.grant, refused.spent.requests]).toEqual([{ _tag: "Refused" }, 0]);
        // Its external requests still counted against the attempt's budget, and refused past it.
        const spent = { ...G.none(1), requests: Budgets.EXTERNAL_REQUESTS };
        const over = G.grant(C.EMPTY, spent, caller, true, npmOf(job), true, 0);
        expect([over.grant._tag, over.spent]).toEqual(["OverBudget", spent]);
      }),
  );

  it.effect("are not reached by a caller that is not the live run, nor past its deadline", () =>
    Effect.gen(function* () {
      const { h, runner, job } = yield* started;
      yield* h.storage.putBudget({ ...G.none(1), requests: 7, bytes: 9, denials: 3 });
      const before = yield* h.storage.budget;
      const stale = { attempt: 2, run: 1 };
      expect(yield* runner.responseBytes(stale, 1)).toBe(false);
      expect(yield* runner.denied(stale, { host: "x.test", reason: "host", path: "/" })).toBe(
        false,
      );
      expect(yield* runner.grant(stale, npmOf(job), true)).toEqual({ _tag: "Refused" });
      expect(yield* runner.grant({ attempt: 1, run: 2 }, npmOf(job), true)).toEqual({
        _tag: "Refused",
      });
      expect(yield* h.storage.budget).toEqual(before);
      // Past the boot deadline, before the alarm has run: no token, nothing counted.
      yield* TestClock.adjust(R.BOOT_MS);
      expect(yield* runner.grant(caller, fetchOf(job), true)).toEqual({ _tag: "Refused" });
      expect(yield* runner.responseBytes(caller, 1)).toBe(false);
      expect(yield* runner.denied(caller, { host: "x.test", reason: "host", path: "/" })).toBe(
        false,
      );
      expect(yield* h.storage.budget).toEqual(before);
    }),
  );

  it.effect("store what the grant made of the run's custody: its window's use counted", () =>
    Effect.gen(function* () {
      const { h, runner, job } = yield* started;
      const usesOf = (l: C.Ledger | undefined) =>
        l?.runs[0]?.state.run.windows.find((w) => w.credential === "read")?.uses;
      expect(usesOf(yield* h.storage.custody)).toBe(0);
      yield* runner.grant(caller, fetchOf(job), true);
      expect(usesOf(yield* h.storage.custody)).toBe(1);
    }),
  );

  it.effect("name each run's custody by its attempt and its run", () =>
    Effect.gen(function* () {
      const { job } = yield* started;
      expect(propsOn(job, "github.com").nonce).toBe("1/1");
      expect(
        C.propsOf(
          job,
          {
            _tag: "StartContainer",
            attempt: 3,
            run: 4,
            container: "jobbox",
            inactivityTimeoutMs: 1,
          },
          "fake-runner-key",
        ).nonce,
      ).toBe("3/4");
    }),
  );

  it("lease response bytes while the budget holds them, a whole positive lease at a time", () => {
    const at = { ...G.none(1), bytes: Budgets.RESPONSE_BYTES - 10 };
    expect(G.lease(at, 10)).toEqual({ spent: { ...at, bytes: Budgets.RESPONSE_BYTES }, ok: true });
    expect(G.lease(at, 11)).toEqual({ spent: at, ok: false });
    for (const bytes of [Number.NaN, -1, 0, 1.5, Budgets.RESPONSE_LEASE + 1, Infinity])
      expect(G.lease(G.none(1), bytes), String(bytes)).toEqual({ spent: G.none(1), ok: false });
    expect(G.lease(G.none(1), Budgets.RESPONSE_LEASE).ok).toBe(true);
  });

  it("record denials, keeping a bounded few, and refuse once spent", () => {
    let spent = G.none(1);
    for (let i = 0; i < G.DENIAL_KEYS + 5; i++) {
      const d = G.denied(spent, { host: `h${i}.test`, reason: "host", path: "/x" });
      expect(d.ok).toBe(true);
      spent = d.spent;
    }
    expect(spent.denials).toBe(G.DENIAL_KEYS + 5);
    expect(spent.denied).toHaveLength(G.DENIAL_KEYS);
    // A host already kept keeps counting.
    const again = G.denied(spent, { host: "h0.test", reason: "host", path: "/y" });
    expect(new Map(again.spent.denied).get("h0.test host")?.count).toBe(2);
    const last = { ...spent, denials: Budgets.DENIED_REQUESTS };
    expect(G.denied(last, { host: "h.test", reason: "host", path: "/" })).toEqual({
      spent: last,
      ok: false,
    });
  });

  it("are an attempt's own: another attempt's are none spent", () => {
    const kept = { ...G.none(1), requests: 7 };
    expect(G.spentOf(kept, 1)).toBe(kept);
    expect(G.spentOf(kept, 2)).toEqual(G.none(2));
    expect(G.spentOf(undefined, 1)).toEqual(G.none(1));
  });

  it.effect("are kept beside the record through the runner", () =>
    Effect.gen(function* () {
      const { h, runner } = yield* started;
      expect(yield* runner.responseBytes(caller, 5)).toBe(true);
      expect(yield* runner.denied(caller, { host: "x.test", reason: "host", path: "/" })).toBe(
        true,
      );
      expect(yield* h.storage.budget).toMatchObject({ attempt: 1, bytes: 5, denials: 1 });
    }),
  );
});

describe("the gate's own sender", () => {
  /** The gate's sender for `of`'s requests, the runner answering it, the mailbox recording each. */
  type Runner = Effect.Success<ReturnType<typeof JR.make>>;
  const senderFor = (
    runner: Pick<Runner, "grant" | "responseBytes" | "denied">,
    of: { attempt: number; run: number },
  ) =>
    Effect.gen(function* () {
      const run = Effect.runPromiseWith(yield* Effect.context<never>());
      const reached: Array<string> = [];
      const send = Send.sender({
        grant: (d, e) => run(runner.grant(of, d, e)),
        budgets: {
          responseBytes: (b) => run(runner.responseBytes(of, b)),
          denied: (d) => run(runner.denied(of, d)),
        },
        fetch: async (url, init) => {
          reached.push(`${init.method} ${url}`);
          return new Response("{}", { status: 200 });
        },
      });
      return {
        reached,
        send: (props: unknown, req: Request) => Effect.promise(() => send(props, req)),
      };
    });
  const post = (url: string) =>
    new Request(url, { method: "POST", headers: { "content-length": "0" }, body: "" });

  it.effect(
    "takes a done to the mailbox from a run no longer live, before its deadline or after, and refuses it an external request",
    () =>
      Effect.gen(function* () {
        const { h, runner, job } = yield* started;
        yield* runner.spec(caller);
        yield* runner.done(caller);
        yield* runner.settled;
        // Its result taken, and the job on to publishing: what done owed has run.
        expect(R.stateOf(h.s.job as R.Job)).toBe("Publishing:booting");
        const after = h.s.job as R.Job;
        expect(C.isLive(after, caller, 0)).toBe(false);
        const box = yield* senderFor(runner, caller);
        const done = "http://job.mergeloop.internal/jobs/self/done";
        // The JobBox's done asked again: the mailbox answers it, as it answers every done.
        expect((yield* box.send(propsOn(job, "job.mergeloop.internal"), post(done))).status).toBe(
          200,
        );
        // A Publisher's done after its report.
        const publisher = {
          ...C.propsOf(
            after,
            {
              _tag: "StartContainer",
              attempt: 1,
              run: 2,
              container: "publisher",
              inactivityTimeoutMs: 1,
            },
            "fake-runner-key",
          ),
          host: "job.mergeloop.internal",
        };
        yield* runner.publisherFetched(1, 2);
        yield* runner.published(1, 2, { _tag: "Created", created: "c".repeat(40) });
        expect(C.isLive(h.s.job, { attempt: 1, run: 2 }, 0)).toBe(false);
        const pub = yield* senderFor(runner, { attempt: 1, run: 2 });
        expect((yield* pub.send(publisher, post(done))).status).toBe(200);
        // And past every deadline.
        yield* TestClock.adjust(R.RUN_MS * 2);
        expect((yield* box.send(propsOn(job, "job.mergeloop.internal"), post(done))).status).toBe(
          200,
        );
        expect(box.reached).toEqual([`POST ${done}`, `POST ${done}`]);
        expect(pub.reached).toEqual([`POST ${done}`]);
        // An external request from a run no longer live: refused, no token, never sent.
        const npm = new Request("https://registry.npmjs.org/effect");
        const refused = yield* box.send(propsOn(job, "registry.npmjs.org"), npm);
        expect(refused.status).not.toBe(200);
        expect(box.reached).toHaveLength(2);
        // None of it counted: no request, no denial, the attempt's budgets never written.
        expect(yield* h.storage.budget).toBeUndefined();
      }),
  );
});
