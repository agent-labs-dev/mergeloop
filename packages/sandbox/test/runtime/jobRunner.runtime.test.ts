// The job runner's Durable Object in local workerd (`Runner.ts`: `JobRunnerObject.activate` with
// fake ports, on a clock the test moves). What only the runtime shows: its rows outlive an
// eviction at every port call, its alarm runs it, a part streams into its rows, a call is
// answered while a command waits, and both of the machine's rules hold in the object: an answer
// is evidence of the moment it was asked, and a deadline is judged by when an event arrives.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as Rows from "../../src/JobRunnerRows.ts";
import type * as J from "../../src/job.ts";
import * as M from "../../src/mailbox.ts";
import * as R from "../../src/runner.ts";
import { requestOf } from "../../src/testing.ts";
import type { World } from "./Runner.ts";
import Stack from "./stack.ts";
import { GATE_LEASE, UPSTREAM_BYTES } from "./Worker.ts";

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
afterAll(destroy(Stack));

const sleep = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

const request = (more: Partial<J.Request> = {}): J.Request =>
  requestOf(more.task ?? "review", more);
const first = { attempt: 1, run: 1 };

/** The test runner `name`: its calls, which fail on anything but a 200, and its upload. */
const runner = (name: string) =>
  Effect.gen(function* () {
    const { url } = yield* stack;
    const attempt = <A>(call: string, ...args: Array<unknown>) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.post(`${url}/runner/${name}/${call}`, {
          body: HttpBody.text(JSON.stringify(args), "application/json"),
        });
        const text = yield* res.text;
        if (res.status !== 200) return yield* Effect.fail(`${call}: ${text}`);
        return JSON.parse(text) as A;
      });
    const call = <A>(c: string, ...args: Array<unknown>) =>
      Effect.mapError(attempt<A>(c, ...args), (e) => new Error(String(e))).pipe(Effect.orDie);
    /** Asked again, as a caller would, while the object was evicted under it. */
    const again = <A>(c: string, ...args: Array<unknown>) =>
      attempt<A>(c, ...args).pipe(
        Effect.tapError(() => sleep(200)),
        Effect.retry({ times: 40 }),
        Effect.mapError((e) => new Error(String(e))),
        Effect.orDie,
      );
    const upload = (file: string, bytes: Uint8Array) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.put(`${url}/runner/${name}/upload/1/1/${file}`, {
          body: HttpBody.uint8Array(bytes, "application/octet-stream"),
        });
        return JSON.parse(yield* res.text) as M.Answer;
      }).pipe(Effect.orDie);
    const state = Effect.map(call<{ state: R.State } | null>("status"), (s) => s?.state);
    /** Polls the state until it is one of `want`, or `ms` pass. */
    const reaches = (want: ReadonlyArray<R.State | undefined>, ms = 20_000) =>
      Effect.gen(function* () {
        const until = Date.now() + ms;
        let s = yield* state;
        while (!want.includes(s) && Date.now() < until) {
          yield* sleep(100);
          s = yield* state.pipe(Effect.catchDefect(() => Effect.succeed(s)));
        }
        return s;
      });
    const world = call<World>("world");
    const logged = (line: string, ms = 20_000) =>
      Effect.gen(function* () {
        const until = Date.now() + ms;
        while (!(yield* world).log.includes(line) && Date.now() < until) yield* sleep(50);
        return (yield* world).log.includes(line);
      });
    /** An upload with no Content-Length: its body streamed in chunks. */
    const unsized = (file: string, bytes: Uint8Array) =>
      Effect.promise(async () => {
        const body = new ReadableStream<Uint8Array>({
          start: (c) => {
            c.enqueue(bytes);
            c.close();
          },
        });
        const res = await fetch(`${url}/runner/${name}/upload/1/1/${file}`, {
          method: "PUT",
          body,
          duplex: "half",
        } as RequestInit);
        return JSON.parse(await res.text()) as M.Answer;
      });
    return { call, again, upload, unsized, state, reaches, world, logged };
  });

const sha256 = (bytes: Uint8Array) =>
  Effect.promise(async () =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
  );

/** A review from start to its result taken, as the JobBox and the requester drive it. */
const review = (r: Effect.Success<ReturnType<typeof runner>>) =>
  Effect.gen(function* () {
    // Told "Accepting", the requester asks again, as it does.
    let reply = yield* r.again<R.Reply>("start", request());
    for (let i = 0; i < 100 && reply._tag === "Refused" && reply.reason === "Accepting"; i++) {
      yield* sleep(100);
      reply = yield* r.again<R.Reply>("start", request());
    }
    expect(reply, JSON.stringify(reply)).toMatchObject({ _tag: "Accepted" });
    yield* r.again("spec", first);
    yield* r.again("done", first);
    expect(yield* r.reaches(["Notifying"])).toBe("Notifying");
    yield* r.again("ack", 1);
    return yield* r.reaches(["Delivered"]);
  });

test(
  "a review's whole life, its part streamed into the object's rows chunk by chunk",
  Effect.gen(function* () {
    const r = yield* runner("life");
    expect(yield* r.call("start", request())).toMatchObject({ _tag: "Accepted" });
    const spec = yield* r.call<M.Answer>("spec", first);
    if (spec._tag !== "Spec") throw new Error(spec._tag);
    // Its spec carries the attempt's token for the model proxy, which the proxy reads back.
    const token = spec.body.slice("spec of 1 with ".length);
    expect(token).toMatch(/^job_[A-Za-z0-9_-]{43}$/);
    expect(yield* r.call("access", first)).toMatchObject({ token, running: true });
    expect(yield* r.state).toBe("Running:working");
    const bytes = crypto.getRandomValues(new Uint8Array(65_536));
    const big = new Uint8Array(3 * 1024 * 1024 + 5);
    for (let at = 0; at < big.length; at += bytes.length)
      big.set(bytes.subarray(0, big.length - at), at);
    const stored = yield* r.upload("result.json", big.subarray(0, 1_000));
    expect(stored).toMatchObject({ _tag: "Stored" });
    const bundle = yield* r.upload("result.bundle", big);
    const sha = yield* sha256(big);
    expect(bundle).toMatchObject({ _tag: "Stored", part: { length: big.length, sha256: sha } });
    expect(yield* r.call("part", { ...first, name: "result.bundle", seq: 1 })).toEqual({
      length: big.length,
      sha256: sha,
    });
    expect(yield* r.call("done", first)).toMatchObject({ _tag: "Done" });
    const log = (yield* r.world).log;
    // The PR read's token, minted for its stretch; then the run's read token, minted as its
    // container started, which is revoked as the job ends.
    expect(log.filter((l) => l.startsWith("mint "))).toEqual(["mint pr", "mint read"]);
    expect(log.slice(-5)).toEqual([
      "stop 1/1",
      "status 1/1",
      `revoke-token fake-read-${log.indexOf("mint read") + 1}`,
      "release 1",
      `deliver 1 ${(stored as { part: M.Part }).part.sha256},${sha}`,
    ]);
    // Revoked as the job ended: the proxy reads no token.
    expect(yield* r.call("access", first)).toBeNull();
    yield* r.call("ack", 1);
    expect(yield* r.state).toBe("Delivered");
    // A week on, the alarm deletes the record and the parts' bytes.
    yield* r.call("warp", R.PURGE_AFTER_MS, true);
    expect(yield* r.reaches([undefined])).toBeUndefined();
    expect(yield* r.call("part", { ...first, name: "result.bundle", seq: 1 })).toBeNull();
    // The count of attempts outlives the purge: the next start is attempt 2.
    yield* r.call("start", request());
    expect(yield* r.call("status")).toMatchObject({ attempt: 2 });
  }),
);

test(
  "evicted at each port call, it runs again what it owed and ends as it would have",
  Effect.gen(function* () {
    const whole = yield* runner("whole");
    expect(yield* review(whole)).toBe("Delivered");
    const calls = (yield* whole.world).calls;
    expect(calls).toBeGreaterThanOrEqual(8);
    for (let at = 1; at <= calls; at++) {
      const r = yield* runner(`evicted-${at}`);
      yield* r.call("setWorld", { evictAt: at });
      expect(yield* review(r), `evicted at call ${at}`).toBe("Delivered");
      const w = yield* r.world;
      expect(w.evictAt, `evicted at call ${at}`).toBeNull();
      expect(w.up, `evicted at call ${at}: a container left up`).toEqual([]);
      expect(w.log, `evicted at call ${at}: one run`).not.toContain("start jobbox 1/2");
      expect(w.log.filter((l) => l === "release 1").length).toBeGreaterThan(0);
      // Custody: every token minted is revoked, whatever await the eviction fell on. A token
      // minted and not yet written is the design's one gap; an eviction falls on a port call,
      // never between a mint's answer and its write, so none is left here.
      // The call the eviction fell on was logged, then evicted before it answered: it minted none.
      const minted = w.log.flatMap((l, i) =>
        l.startsWith("mint ") && i + 1 !== at
          ? l
              .slice(5)
              .split("+")
              .map((c) => `fake-${c}-${i + 1}`)
          : [],
      );
      const revoked = new Set(
        w.log.filter((l) => l.startsWith("revoke-token ")).map((l) => l.slice(13)),
      );
      expect(
        minted.filter((t) => !revoked.has(t)),
        `evicted at call ${at}: left unrevoked`,
      ).toEqual([]);
      // And at every port call, whatever await the eviction fell on, custody's rule held: a token
      // the live run did not hold in an open window was owed a revoke.
      expect(w.broken, `evicted at call ${at}: a token owed no revoke`).toEqual([]);
    }
  }),
  { timeout: 600_000 },
);

test(
  "the alarm runs it, in the object's clock: a run past its deadline is ended",
  Effect.gen(function* () {
    const r = yield* runner("alarm");
    yield* r.call("start", request());
    yield* r.call("spec", first);
    yield* r.call("warp", R.RUN_MS, true);
    expect(yield* r.reaches(["Notifying"])).toBe("Notifying");
    expect((yield* r.call<R.Job>("job")).phase).toMatchObject({
      result: { failure: "DeadlineExceeded" },
    });
    expect((yield* r.world).up).toEqual([]);
  }),
);

test(
  "a part that breaks off, or runs past its length, keeps no chunk and its stream is cancelled",
  Effect.gen(function* () {
    const r = yield* runner("broken-part");
    // Two chunks and more written before the body breaks off.
    const broke = yield* r.call<{ failed: string; left: boolean }>(
      "brokenPart",
      "breaks",
      2.5 * 1024 * 1024,
    );
    expect(broke.failed).toContain("the body broke off");
    expect(broke.left).toBe(false);
    const longer = yield* r.call<{ failed: string; left: boolean; cancelled: boolean }>(
      "brokenPart",
      "longer",
      2.5 * 1024 * 1024,
    );
    expect(longer).toMatchObject({ left: false, cancelled: true });
    expect(longer.failed).toContain("longer than its length");
    const shorter = yield* r.call<{ failed: string; left: boolean }>(
      "brokenPart",
      "shorter",
      2.5 * 1024 * 1024,
    );
    expect(shorter.failed).toContain("shorter than its length");
    expect(shorter.left).toBe(false);
  }),
);

test(
  "reads a stored part's bytes without the lock only inside a transaction",
  Effect.gen(function* () {
    const r = yield* runner("partReads");
    expect(yield* r.call("partReads")).toEqual({ outside: true, inside: false });
  }),
);

test(
  "keeps no table for questions alone, and makes its tables on the first start",
  Effect.gen(function* () {
    const r = yield* runner("lazy");
    expect(yield* r.call("status")).toBeNull();
    expect(yield* r.call("result", 1)).toEqual({ _tag: "None" });
    expect(yield* r.call("tables")).toEqual([]);
    expect(yield* r.call("start", request())).toMatchObject({ _tag: "Accepted" });
    expect(yield* r.call("tables")).toEqual(["runner_chunk", "runner_one", "runner_owed"]);
    expect(yield* r.call("status")).toMatchObject({ attempt: 1 });
  }),
);

test(
  "a transaction that fails partway keeps none of its writes",
  Effect.gen(function* () {
    const r = yield* runner("transaction");
    expect(yield* r.call("failedTransaction")).toBeNull();
  }),
);

test(
  "an answer is evidence of the moment it was asked: one asked before the run was up releases nothing",
  Effect.gen(function* () {
    const r = yield* runner("late-answer");
    yield* r.call("setWorld", { upOnStart: false, hold: ["status"] });
    yield* r.call("start", request());
    // The tick's check finds the run not up yet, and its answer is held.
    yield* r.call("warp", R.TICK_MS, true);
    expect(yield* r.logged("status 1/1")).toBe(true);
    // Meanwhile the run comes up and fetches its spec.
    yield* r.call("setWorld", { up: ["1/1"] });
    expect(yield* r.call("spec", first)).toMatchObject({ _tag: "Spec" });
    expect(yield* r.state).toBe("Running:working");
    // The earlier answer, "not running", arrives now.
    yield* r.call("setWorld", { hold: [] });
    yield* sleep(1_000);
    expect(yield* r.state).toBe("Running:working");
    const log = (yield* r.world).log;
    // Nothing of the run let go: the PR read's own token, revoked as its stretch ended, aside.
    expect(
      log.filter(
        (l) => /^(revoke|release|deliver)/.test(l) && !l.startsWith("revoke-token fake-pr-"),
      ),
    ).toEqual([]);
  }),
);

test(
  "an answer is evidence of the moment it was asked: while booting, none says stopped",
  Effect.gen(function* () {
    const r = yield* runner("late-answer-booting");
    yield* r.call("setWorld", { upOnStart: false, hold: ["status"] });
    yield* r.call("start", request());
    yield* r.call("warp", R.TICK_MS, true);
    expect(yield* r.logged("status 1/1")).toBe(true);
    // The run comes up after its check looked; then the job is cancelled.
    yield* r.call("setWorld", { up: ["1/1"] });
    yield* r.call("cancel", (yield* r.call<R.Job>("job")).digest);
    expect(yield* r.state).toBe("Stopping");
    yield* r.call("setWorld", { hold: [] });
    expect(yield* r.reaches(["Notifying"])).toBe("Notifying");
    // Told only once the run was stopped, by a check asked after the stop.
    const log = (yield* r.world).log;
    expect(log.indexOf("stop 1/1")).toBeGreaterThan(-1);
    expect(log.findIndex((l) => l.startsWith("revoke-token fake-read-"))).toBeGreaterThan(
      log.indexOf("stop 1/1"),
    );
    expect((yield* r.world).up).toEqual([]);
  }),
);

test(
  "a deadline is judged by when an event arrives, not by whether the alarm ran first",
  Effect.gen(function* () {
    // The Publisher's report, past its deadline, before any alarm ran: overdue, not taken.
    const p = yield* runner("late-report");
    yield* p.call("start", request({ task: "rebase" }));
    yield* p.call("publisherFetched", 1, 1);
    yield* p.call("warp", R.PREPARE_MS, false);
    yield* p.call("prepared", 1, 1, { _tag: "Clean", created: "new0" });
    expect(yield* p.reaches(["Notifying"])).toBe("Notifying");
    expect((yield* p.call<R.Job>("job")).phase).toMatchObject({
      result: { failure: "DeadlineExceeded" },
    });
    expect((yield* p.world).log.some((l) => l.startsWith("update"))).toBe(false);
    // The JobBox's done, past the run's deadline: the run is past its time, and that is its
    // answer, stored; the alarm then ends it.
    const j = yield* runner("late-done");
    yield* j.call("start", request());
    yield* j.call("spec", first);
    yield* j.call("warp", R.RUN_MS, false);
    expect(yield* j.call("done", first)).toMatchObject({ _tag: "Refused", status: 410 });
    expect((yield* j.call<R.Job>("job")).phase).not.toHaveProperty("ending");
    yield* j.call("warp", 0, true);
    expect(yield* j.reaches(["Notifying"])).toBe("Notifying");
    expect((yield* j.call<R.Job>("job")).phase).toMatchObject({
      result: { failure: "DeadlineExceeded" },
    });
  }),
);

test(
  "answers the slots' confirm while its start waits on the lease",
  Effect.gen(function* () {
    const r = yield* runner("confirm");
    yield* r.call("setWorld", { hold: ["acquire"] });
    const start = yield* Effect.forkChild(r.call<R.Reply>("start", request()));
    expect(yield* r.logged("acquire 1")).toBe(true);
    // Answered while the start waits, and "running": the attempt may still start a container.
    expect(yield* r.call("confirm", { key: "k", attempt: 1, ceiling: 0 })).toBe("running");
    yield* r.call("setWorld", { hold: [] });
    expect(yield* Fiber.join(start)).toMatchObject({ _tag: "Accepted" });
  }),
);

test(
  "a part with no length is refused for that; one at each bound is stored whole, up to the last part",
  Effect.gen(function* () {
    const r = yield* runner("bounds");
    yield* r.call("start", request());
    yield* r.call("spec", first);
    expect(yield* r.unsized("result.bundle", new Uint8Array(10))).toMatchObject({
      _tag: "Refused",
      status: 411,
    });
    const sizes = [Rows.CHUNK, Rows.CHUNK + 1, M.PART_MAX];
    for (const size of sizes) {
      const bytes = new Uint8Array(size);
      for (let at = 0; at < size; at += 65_536)
        bytes.set(crypto.getRandomValues(new Uint8Array(Math.min(65_536, size - at))), at);
      const sha = yield* sha256(bytes);
      const stored = yield* r.upload("result.bundle", bytes);
      expect(stored, `${size} bytes`).toMatchObject({
        _tag: "Stored",
        part: { length: size, sha256: sha },
      });
      const { seq } = (stored as { part: M.Part }).part;
      expect(yield* r.call("part", { ...first, name: "result.bundle", seq })).toEqual({
        length: size,
        sha256: sha,
      });
    }
    // The rest of the parts, one byte each, then one past them.
    for (let i = sizes.length; i < M.PARTS_MAX; i++)
      expect(yield* r.upload("result.json", new Uint8Array(1))).toMatchObject({ _tag: "Stored" });
    expect(yield* r.upload("result.json", new Uint8Array(1))).toMatchObject({
      _tag: "Refused",
      status: 413,
    });
  }),
  { timeout: 300_000 },
);

test(
  "a purge of an attempt in the rows deletes its parts, its proxy token and the proxy's record of it, and nothing of a later attempt",
  Effect.gen(function* () {
    const r = yield* runner("purge-earlier");
    expect(yield* r.call("purgeEarlier")).toEqual({
      record: 2,
      box: 2,
      answers: ["2/0"],
      spec: true,
      parts: { 1: false, 2: true, 10: true },
      proxy: [false, true],
      meter: [false, true],
    });
  }),
);

test(
  "evicted with its record gone and commands owed, its alarm alone wakes it to run them",
  Effect.gen(function* () {
    const r = yield* runner("alarm-only");
    yield* r.call("start", request());
    yield* r.call("spec", first);
    yield* r.upload("result.json", new Uint8Array(10));
    yield* r.call("done", first);
    yield* r.call("ack", 1);
    expect(yield* r.reaches(["Delivered"])).toBe("Delivered");
    // A week on, the purge: its release answers nothing, and stays owed.
    yield* r.call("setWorld", { unknown: ["release"] });
    yield* r.call("warp", R.PURGE_AFTER_MS, true);
    expect(yield* r.reaches([undefined])).toBeUndefined();
    const owing = (yield* r.world).log.length;
    yield* Effect.exit(r.call("evict"));
    yield* r.call("setWorld", { unknown: [] });
    // No call runs what is owed: only the alarm the object armed, once it is due.
    expect((yield* r.world).log.length).toBe(owing);
    yield* r.call("warp", R.STOP_TICK_MS * 64, true);
    yield* r.logged("release 1");
    const after = (yield* r.world).log.slice(owing);
    expect(after).toContain("release 1");
  }),
  { timeout: 120_000 },
);

test(
  "the gate's fetch serves one run's requests: each its own handle and services, an upload its length, two streams leasing at once",
  Effect.gen(function* () {
    const { url } = yield* stack;
    const r = yield* runner("gate-two-requests");
    yield* r.call("start", request());
    const at = (method: string, host: string, path: string) =>
      `${url}/gate/${method}/gate-two-requests/1/1/${host}/${path}`;
    const through = (method: string, host: string, path: string, init: RequestInit = {}) =>
      Effect.promise(async () => {
        const res = await fetch(at(method, host, path), { method: "POST", ...init });
        return { status: res.status, body: await res.text() };
      });
    // Separate requests to the Worker: the second's grant is asked of the runner as the first's was.
    const spec = yield* through("GET", "job.mergeloop.internal", "jobs/self/spec");
    expect([spec.status, spec.body.startsWith("spec of 1")], spec.body).toEqual([200, true]);
    const models = yield* through("HEAD", "models.mergeloop.internal", "anthropic/api/hello");
    expect(models).toEqual({ status: 200, body: "models models.mergeloop.internal HEAD" });
    // The proxy's record past its response, through that request's own execution context.
    for (let i = 0; i < 100; i++) {
      const waited = yield* Effect.promise(async () => (await fetch(`${url}/waited`)).json());
      if ((waited as Array<string>).length > 0) break;
      yield* sleep(20);
    }
    const waited = yield* Effect.promise(async () => (await fetch(`${url}/waited`)).json());
    expect(waited).toEqual(["models.mergeloop.internal HEAD"]);
    // An upload of a declared length reaches the mailbox with it.
    const result = new TextEncoder().encode('{"ok":true}');
    const stored = yield* through("POST", "job.mergeloop.internal", "jobs/self/files/result.json", {
      body: result,
      headers: { "content-length": String(result.length), "content-type": "application/json" },
    });
    expect(stored.status, stored.body).toBe(200);
    // Two answers from the internet streamed at once, each leasing its bytes as it goes, each lease
    // slow to answer: the first's container hangs up while both wait on leases; the second's goes
    // on to its end. Local workerd does not tell the Worker of a hang-up, so the first's lease is
    // not cut here: what this shows is the two streams' leases, at once, in the runtime.
    yield* r.call("setWorld", { leaseMs: 300 });
    const streamed = yield* Effect.promise(async () => {
      const first = new AbortController();
      const [a, b] = await Promise.all([
        fetch(at("GET", "registry.npmjs.org", "a"), { method: "POST", signal: first.signal }),
        fetch(at("GET", "registry.npmjs.org", "b"), { method: "POST" }),
      ]);
      const ra = a.body?.getReader();
      const rb = b.body?.getReader();
      const [, firstOfB] = await Promise.all([ra?.read(), rb?.read()]);
      // Both past their first piece, so each next asks a lease: hang up while they wait.
      await new Promise((r) => setTimeout(r, 100));
      first.abort();
      const firstEnded = await ra?.read().then(
        () => "read",
        () => "aborted",
      );
      let n = firstOfB?.value?.length ?? 0;
      for (;;) {
        const next = await rb?.read();
        if (next === undefined || next.done) break;
        n += next.value.length;
      }
      return { a: a.status, b: b.status, firstEnded, second: n };
    });
    expect(streamed).toEqual({ a: 200, b: 200, firstEnded: "aborted", second: UPSTREAM_BYTES });
    yield* r.call("setWorld", { leaseMs: 0 });
    const whole = yield* through("GET", "registry.npmjs.org", "c");
    expect([whole.status, whole.body.length]).toEqual([200, UPSTREAM_BYTES]);
    // Leased in the gate's small leases: the two whole streams' bytes at the least, and a few
    // leases more, for the first's part and what the pool held over.
    const leased = (yield* r.call<number | null>("leasedBytes")) ?? 0;
    expect(leased % GATE_LEASE).toBe(0);
    expect(leased).toBeGreaterThanOrEqual(2 * UPSTREAM_BYTES);
    expect(leased).toBeLessThanOrEqual(3 * UPSTREAM_BYTES + 4 * GATE_LEASE);
  }),
  { timeout: 120_000 },
);

test(
  "a container's request, minted by its runner with props, reaches the gate through the Worker's own fetch",
  Effect.gen(function* () {
    const r = yield* runner("via-gate");
    yield* r.call("start", request());
    const props = {
      role: "job",
      key: "via-gate",
      nonce: "1/1",
      host: "job.mergeloop.internal",
      repo: "o/r",
      agent: true,
    };
    const spec = yield* r.call<{ status: number; body: string }>(
      "viaGate",
      props,
      "GET",
      "http://job.mergeloop.internal/jobs/self/spec",
    );
    expect([spec.status, spec.body.startsWith("spec of 1")], spec.body).toEqual([200, true]);
    // Props that name no run: the gate's bare 404.
    const none = yield* r.call<{ status: number; body: string }>(
      "viaGate",
      { ...props, nonce: "none" },
      "GET",
      "http://job.mergeloop.internal/jobs/self/spec",
    );
    expect(none).toEqual({ status: 404, body: "" });
  }),
  { timeout: 120_000 },
);

test(
  "the ports built over the object's own read the record it holds: none, then the job started",
  Effect.gen(function* () {
    const r = yield* runner("ports-see");
    expect(yield* r.call("portsSee")).toBeNull();
    yield* r.call("start", request());
    expect(yield* r.call("portsSee")).toBe(1);
  }),
  { timeout: 120_000 },
);

test(
  "the ports built over the object's own tell its runner of a late refusal: the run's start is owed again",
  Effect.gen(function* () {
    const r = yield* runner("refused-late");
    yield* r.call("start", request());
    const starts = (owed: Array<string>) => owed.filter((c) => c === "StartContainer").length;
    expect(starts(yield* r.call<Array<string>>("owed"))).toBe(0);
    yield* r.call("refusedLate", 1, 1);
    expect(starts(yield* r.call<Array<string>>("owed"))).toBe(1);
  }),
  { timeout: 120_000 },
);
