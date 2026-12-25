// The sandbox Worker's default fetch, over a fake runner, model proxy and internet: props that name
// no run get a bare 404 and reach no runner; every other request passes the gate and the run's
// grant, then goes to the runner's mailbox, the model proxy or the internet by the host it was
// allowed for. Each run keeps one sender, so its pool of response bytes is leased once; the runner
// object, the request's props, services and signal are each request's own, and each response
// leases with its own. A failure on the way answers a bare 502 and logs nothing of the request; an
// interrupted request cancels its body and waits for the work it started.
import { describe, expect, it } from "@effect/vitest";
import type { Custody, Gate, Rows } from "@mergeloop/gate";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as GF from "../src/gateFetch.ts";
import type * as JR from "../src/JobRunner.ts";
import type * as Mailbox from "../src/mailbox.ts";

/** Who a request is served for: a service each request provides its own of. */
class Who extends Context.Service<Who, { readonly name: string }>()("test/gateFetch/Who") {}

/** A reference each request sets its own of, as the platform's execution context is one. */
const Tenant = Context.Reference<string>("test/gateFetch/Tenant", { defaultValue: () => "none" });

const TOKEN = "fake-read-token-1";

const props = (p: Partial<Rows.Props> = {}): Rows.Props => ({
  role: "job",
  key: "fake-runner-key",
  nonce: "1/1",
  host: "github.com",
  repo: "Owner/Repo",
  agent: true,
  ...p,
});
const JOB = props({ host: "job.mergeloop.internal" });
const MODELS = props({ host: "models.mergeloop.internal" });
const NPM = props({ host: "registry.npmjs.org" });

/** A body the test can tell was let go of. */
const tracked = (text = "abcd") => {
  const s = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start: (c) => {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
    cancel: () => {
      s.cancelled = true;
    },
  });
  return { s, body };
};

type Fail =
  | "runner"
  | "grant"
  | "denied"
  | "spec"
  | "models"
  | "fetch"
  | "fetchSync"
  | "bytes"
  | "die"
  | "tagged"
  | "spaced";

/** Waits, on the platform's timers, until `done` holds. */
const until = (done: () => boolean) =>
  Effect.promise(async () => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 1));
    if (!done()) throw new Error("the condition never held");
  });

/** A world of fakes: what each runner, the proxy and the internet were asked. */
const world = (
  grant: Custody.Grant = { _tag: "Pass" },
  o: { lease?: number; stopWaitMs?: number } = {},
) => {
  const log: Array<string> = [];
  /** Each lookup of a runner object, by key and the request's `Who`. */
  const runners: Array<string> = [];
  const sent: Array<{ url: string; auth: string | undefined; signal: AbortSignal }> = [];
  const models: Array<{ who: string; tenant: string; request: Request; props: Rows.Props }> = [];
  const uploads: Array<{ length: number | undefined; text: string }> = [];
  const fails = new Set<Fail>();
  /** Whether the internet answers only once its signal aborts, then with a failure. */
  const hang = {
    on: false,
    /** The internet ignores its signal and never answers. */
    deaf: false,
    /** The internet answers only as its signal aborts: an answer landing as it is interrupted. */
    late: false,
    lateBody: undefined as { cancelled: boolean } | undefined,
    /** On its signal's abort, the internet fails: with the abort itself, or for its own reason. */
    onAbort: undefined as "abort" | "fresh" | "own" | undefined,
    /** The internet fails at once with an abort error of its own, with no abort of ours. */
    upstreamAbort: false,
    /** The late answer's body takes this long to cancel. */
    lateCancelMs: 0,
    lateCancelled: false,
  };
  /**
   * A grant, or a lease, that fails for its own reason once the test says, whatever the signal:
   * it waits uninterruptibly, so a hang-up meanwhile does not stop it.
   */
  const failsAfter: { grant?: Deferred.Deferred<void>; bytes?: Deferred.Deferred<void> } = {};
  const failLater = (d: Deferred.Deferred<void>, at: Fail) =>
    Effect.uninterruptible(Effect.andThen(Deferred.await(d), Effect.fail(boom(at))));
  /** Whether a lease waits for the test's answer, each asked lease named by who asked it. */
  const leases = {
    held: false,
    asked: [] as Array<{ readonly who: string; readonly answer: Deferred.Deferred<boolean> }>,
  };
  /** Whether a grant, or the proxy, waits until interrupted; then what its finalizer saw. */
  const waits = {
    grant: false,
    models: false,
    modelsInterrupted: false,
    modelsFinalized: false,
    /** A grant, or the proxy, that never ends, even interrupted. */
    grantDeaf: false,
    modelsDeaf: false,
    /** The proxy interrupting itself, with no abort of ours. */
    modelsInterrupts: false,
    /** A grant that answers only after a turn of the platform's timers. */
    grantLater: false,
  };
  /**
   * What a failure says: the token, so a log that repeats it is seen. The proxy's failure is named
   * with the token too, as a failure's name is whatever made it.
   */
  const boom = (at: Fail) =>
    Object.assign(
      new Error(`${at} failed holding ${TOKEN}`),
      at === "models" ? { name: TOKEN } : {},
    );
  const runner = (key: string, name: string): GF.Runner<Error> => {
    const who = (c: Mailbox.Caller) => `${key} ${c.attempt}/${c.run}`;
    const failing = <A>(at: Fail, effect: Effect.Effect<A, Error>) =>
      fails.has(at) ? Effect.fail(boom(at)) : effect;
    return {
      grant: (caller, decision: Gate.Decision, external) =>
        failing(
          "grant",
          Effect.andThen(
            Effect.sync(() =>
              log.push(
                `grant ${who(caller)} ${decision._tag} ${external ? "external" : "internal"}`,
              ),
            ),
            failsAfter.grant !== undefined
              ? failLater(failsAfter.grant, "grant")
              : waits.grantDeaf
                ? Effect.uninterruptible(Effect.never)
                : waits.grant
                  ? Effect.never
                  : waits.grantLater
                    ? Effect.as(
                        Effect.promise(() => new Promise((r) => setTimeout(r, 1))),
                        grant,
                      )
                    : Effect.succeed(grant),
          ),
        ),
      responseBytes: (caller, bytes) =>
        failing(
          "bytes",
          Effect.gen(function* () {
            log.push(`bytes ${who(caller)} ${bytes}`);
            if (failsAfter.bytes !== undefined) return yield* failLater(failsAfter.bytes, "bytes");
            if (!leases.held) return true;
            const answer = yield* Deferred.make<boolean>();
            leases.asked.push({ who: name, answer });
            return yield* Deferred.await(answer);
          }),
        ),
      denied: (caller, denial) =>
        failing(
          "denied",
          Effect.sync(() => {
            log.push(`denied ${who(caller)} ${denial.reason}`);
            return true;
          }),
        ),
      spec: (caller) =>
        failing(
          "spec",
          Effect.sync(() => {
            log.push(`spec ${who(caller)}`);
            return { _tag: "Spec", body: "the spec" } as Mailbox.Answer;
          }),
        ),
      uploadStream: (caller, name, length, stream) =>
        Effect.promise(async () => {
          log.push(`upload ${who(caller)} ${name}`);
          uploads.push({ length, text: await new Response(stream).text() });
          return {
            _tag: "Stored",
            part: { name: "result.json", seq: 0, length: length ?? 0, sha256: "0".repeat(64) },
          } as Mailbox.Answer;
        }),
      done: () => Effect.die("not asked"),
      publisher: (caller, phase, call) =>
        Effect.sync(() => {
          log.push(`publisher ${who(caller)} ${phase} ${call._tag}`);
          return (
            call._tag === "part"
              ? { _tag: "Refused", status: 409, reason: "the spec was not fetched" }
              : { _tag: "Taken" }
          ) as JR.PublisherAnswer;
        }),
      publisherMay: (caller, phase, call) =>
        Effect.sync(() => {
          log.push(`may ${who(caller)} ${phase} ${call}`);
          return undefined;
        }),
      readStream: () => Effect.die("not asked"),
    };
  };
  const fetch = GF.make<Error, Who>({
    runner: (key) =>
      Effect.gen(function* () {
        const name = (yield* Who).name;
        runners.push(`${key} ${name}`);
        if (fails.has("runner")) return yield* Effect.fail(boom("runner"));
        if (fails.has("die")) return yield* Effect.die(boom("die"));
        if (fails.has("tagged"))
          return yield* Effect.fail(Object.assign(boom("tagged"), { _tag: "RunnerUnreachable" }));
        if (fails.has("spaced"))
          return yield* Effect.fail(Object.assign(boom("spaced"), { name: "Bad name=x" }));
        return runner(key, name);
      }),
    models: (p, request) =>
      Effect.gen(function* () {
        const who = (yield* Who).name;
        const tenant = yield* Tenant;
        if (fails.has("models")) return yield* Effect.fail(boom("models"));
        models.push({ who, tenant, request, props: p });
        log.push(`models ${p.host} ${request.method} ${new URL(request.url).pathname}`);
        if (waits.modelsDeaf) return yield* Effect.uninterruptible(Effect.never);
        if (waits.modelsInterrupts) return yield* Effect.interrupt;
        if (waits.models)
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                waits.modelsInterrupted = true;
              }),
            ),
            // A finalizer that takes a while: the handler must not end before it has.
            Effect.ensuring(
              Effect.andThen(
                Effect.promise(() => new Promise((r) => setTimeout(r, 20))),
                Effect.sync(() => {
                  waits.modelsFinalized = true;
                }),
              ),
            ),
          );
        return new Response("from the proxy");
      }),
    fetch: (url, init) => {
      if (fails.has("fetchSync")) throw boom("fetchSync");
      return (async () => {
        if (fails.has("fetch")) throw boom("fetch");
        const auth = init.headers.find(([k]) => k === "authorization")?.[1];
        sent.push({ url, auth, signal: init.signal });
        if (hang.deaf) return new Promise<Response>(() => {});
        if (hang.upstreamAbort) throw new DOMException("the upstream gave up", "AbortError");
        if (hang.onAbort !== undefined)
          return new Promise<Response>((_, reject) =>
            init.signal.addEventListener("abort", () =>
              reject(
                hang.onAbort === "abort"
                  ? init.signal.reason
                  : hang.onAbort === "fresh"
                    ? new DOMException("aborted", "AbortError")
                    : new TypeError("connection reset"),
              ),
            ),
          );
        if (hang.late)
          return new Promise<Response>((resolve) =>
            init.signal.addEventListener("abort", () => {
              // A body still open: what is not read of it is there to be cancelled.
              const s = { cancelled: false };
              hang.lateBody = s;
              const body = new ReadableStream<Uint8Array>({
                cancel: async () => {
                  s.cancelled = true;
                  await new Promise((r) => setTimeout(r, hang.lateCancelMs));
                  hang.lateCancelled = true;
                },
              });
              resolve(new Response(body));
            }),
          );
        if (hang.on)
          return new Promise<Response>((_, reject) => {
            if (init.signal.aborted) reject(new Error("aborted"));
            init.signal.addEventListener("abort", () => reject(new Error("aborted")));
          });
        return new Response("upstream");
      })();
    },
    ...(o.lease === undefined ? {} : { lease: o.lease }),
    ...(o.stopWaitMs === undefined ? {} : { stopWaitMs: o.stopWaitMs }),
  });
  const send = (p: unknown, request: Request, name = "one") =>
    fetch(p, request).pipe(
      Effect.provideService(Who, { name }),
      Effect.provideService(Tenant, `tenant-${name}`),
    );
  const ask = (p: unknown, method: string, url: string, init: RequestInit = {}, name = "one") =>
    send(p, new Request(url, { method, duplex: "half", ...init } as RequestInit), name);
  return {
    send,
    ask,
    log,
    runners,
    sent,
    models,
    uploads,
    fails,
    hang,
    leases,
    waits,
    failsAfter,
  };
};

const text = (r: Response) => Effect.promise(() => r.text());

describe("the sandbox Worker's default fetch", () => {
  it.effect("answers props that do not decode, or name no run, a bare 404, asking no runner", () =>
    Effect.gen(function* () {
      const w = world();
      for (const p of [{}, props({ nonce: "nonce" }), props({ nonce: "0/1" }), null]) {
        const res = yield* w.ask(p, "GET", "https://github.com/owner/repo.git/info/refs");
        expect(res.status, JSON.stringify(p)).toBe(404);
        expect(yield* text(res)).toBe("");
      }
      expect([w.runners, w.log, w.sent]).toEqual([[], [], []]);
    }),
  );

  it.effect("answers bad props and a bad nonce alike, letting each one's body go unread", () =>
    Effect.gen(function* () {
      const w = world();
      const answers: Array<string> = [];
      for (const p of [{ role: "job" }, props({ nonce: "nonce" })]) {
        const { s, body } = tracked();
        const res = yield* w.ask(p, "POST", "https://github.com/owner/repo.git/git-upload-pack", {
          body,
        });
        expect(s.cancelled, JSON.stringify(p)).toBe(true);
        answers.push(JSON.stringify([res.status, [...res.headers], yield* text(res)]));
      }
      expect(answers[0]).toBe(answers[1]);
    }),
  );

  it.effect("sends an allowed request upstream after the run's grant, its token as granted", () =>
    Effect.gen(function* () {
      const w = world({ _tag: "Inject", credential: "read", token: TOKEN });
      const url = "https://github.com/owner/repo.git/info/refs?service=git-upload-pack";
      const res = yield* w.ask(props(), "GET", url);
      expect(yield* text(res)).toBe("upstream");
      // Its grant, then its lease of response bytes as the body is read.
      expect(w.runners).toEqual(["fake-runner-key one", "fake-runner-key one"]);
      expect(w.log[0]).toBe("grant fake-runner-key 1/1 Allow external");
      expect(w.sent.map(({ url, auth }) => ({ url, auth }))).toEqual([
        { url, auth: `Basic ${btoa(`x-access-token:${TOKEN}`)}` },
      ]);
    }),
  );

  it.effect("hands the internet and the proxy the request's signal: a hang-up aborts each", () =>
    Effect.gen(function* () {
      const w = world();
      const hangUp = new AbortController();
      const signal = hangUp.signal;
      yield* w.ask(NPM, "GET", "https://registry.npmjs.org/left-pad", { signal });
      yield* w.ask(MODELS, "HEAD", "http://models.mergeloop.internal/anthropic/api/hello", {
        signal,
      });
      const signals = [w.sent[0]?.signal, w.models[0]?.request.signal];
      expect(signals.map((s) => s?.aborted)).toEqual([false, false]);
      hangUp.abort();
      expect(signals.map((s) => s?.aborted)).toEqual([true, true]);
    }),
  );

  it.effect("aborts the internet's signal when the request is interrupted", () =>
    Effect.gen(function* () {
      const w = world();
      w.hang.on = true;
      const fiber = yield* Effect.forkChild(
        w.ask(NPM, "GET", "https://registry.npmjs.org/left-pad"),
      );
      for (let i = 0; i < 200 && w.sent.length === 0; i++)
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 1)));
      expect(w.sent[0]?.signal.aborted).toBe(false);
      yield* Fiber.interrupt(fiber);
      expect(w.sent[0]?.signal.aborted).toBe(true);
    }),
  );

  it.effect("takes the job's own host to its runner's mailbox, through the run's grant", () =>
    Effect.gen(function* () {
      const w = world();
      const res = yield* w.ask(JOB, "GET", "http://job.mergeloop.internal/jobs/self/spec");
      expect(res.status).toBe(200);
      expect(yield* text(res)).toBe("the spec");
      expect(w.log).toEqual([
        "grant fake-runner-key 1/1 Allow internal",
        "spec fake-runner-key 1/1",
      ]);
      expect(w.sent).toEqual([]);
    }),
  );

  it.effect("takes the artifacts host to the runner's mailbox, not the internet", () =>
    Effect.gen(function* () {
      const w = world();
      const p = props({
        role: "publisher",
        phase: "publishing",
        host: "artifacts.mergeloop.internal",
      });
      const res = yield* w.ask(p, "GET", "http://artifacts.mergeloop.internal/jobs/self/bundle/0");
      expect([res.status, yield* text(res)]).toEqual([
        409,
        "mergeloop mailbox: the spec was not fetched",
      ]);
      expect(w.log).toEqual([
        "grant fake-runner-key 1/1 Allow internal",
        "publisher fake-runner-key 1/1 publishing part",
      ]);
      expect([w.sent, w.models]).toEqual([[], []]);
    }),
  );

  it.effect("takes the model proxy's host to the proxy, through the run's grant, unfollowed", () =>
    Effect.gen(function* () {
      const w = world();
      const res = yield* w.ask(
        MODELS,
        "HEAD",
        "http://models.mergeloop.internal/anthropic/api/hello",
      );
      expect(res.status).toBe(200);
      expect(w.log).toEqual([
        "grant fake-runner-key 1/1 Allow internal",
        "models models.mergeloop.internal HEAD /anthropic/api/hello",
      ]);
      expect(w.models[0]?.request.redirect).toBe("manual");
      expect(w.sent).toEqual([]);
    }),
  );

  it.effect("gives each internal host its body's declared length, and a chunked one none", () =>
    Effect.gen(function* () {
      const w = world();
      const fixed = { body: "abcd", headers: { "content-length": "4" } };
      const chunked = () => ({ body: tracked().body });
      const upload = "http://job.mergeloop.internal/jobs/self/files/result.json";
      expect((yield* w.ask(JOB, "POST", upload, fixed)).status).toBe(200);
      expect((yield* w.ask(JOB, "POST", upload, chunked())).status).toBe(200);
      expect(w.uploads).toEqual([
        { length: 4, text: "abcd" },
        { length: undefined, text: "abcd" },
      ]);

      const publisher = props({ role: "publisher", phase: "preparing", host: JOB.host });
      const report = '{"_tag":"Conflict"}';
      const reported = yield* w.ask(publisher, "POST", upload, {
        body: report,
        headers: { "content-length": String(report.length) },
      });
      expect([reported.status, yield* text(reported)]).toEqual([200, "{}"]);
      expect(w.log).toContain("publisher fake-runner-key 1/1 preparing report");
      const unsized = yield* w.ask(publisher, "POST", upload, chunked());
      expect([unsized.status, yield* text(unsized)]).toEqual([
        411,
        "mergeloop mailbox: a length is required",
      ]);

      const messages = "http://models.mergeloop.internal/anthropic/v1/messages";
      yield* w.ask(MODELS, "POST", messages, fixed);
      yield* w.ask(MODELS, "POST", messages, chunked());
      expect(w.models.map((m) => m.request.headers.get("content-length"))).toEqual(["4", null]);
      expect(yield* Effect.promise(async () => w.models[0]?.request.text())).toBe("abcd");
    }),
  );

  it.effect("refuses what the gate or the run's custody refuses, recorded, sending nothing", () =>
    Effect.gen(function* () {
      const denied = world();
      const push = "https://github.com/owner/repo.git/info/refs?service=git-receive-pack";
      expect((yield* denied.ask(props(), "GET", push)).status).toBe(403);
      expect(denied.log.some((l) => l.startsWith("denied fake-runner-key 1/1"))).toBe(true);
      const refused = world({ _tag: "Refused" });
      const fetch = "https://github.com/owner/repo.git/info/refs?service=git-upload-pack";
      expect((yield* refused.ask(props(), "GET", fetch)).status).toBe(403);
      expect([denied.sent, refused.sent]).toEqual([[], []]);
    }),
  );

  it.effect("looks the runner object up anew for every call, with that request's services", () =>
    Effect.gen(function* () {
      const w = world();
      const spec = new Request("http://job.mergeloop.internal/jobs/self/spec");
      yield* w.send(JOB, spec, "first");
      const npm = new Request("https://registry.npmjs.org/left-pad");
      expect(yield* text(yield* w.send(NPM, npm, "second"))).toBe("upstream");
      const hello = new Request("http://models.mergeloop.internal/anthropic/api/hello", {
        method: "HEAD",
      });
      yield* w.send(MODELS, hello, "third");
      const push = new Request(
        "https://github.com/owner/repo.git/info/refs?service=git-receive-pack",
      );
      expect((yield* w.send(props(), push, "fourth")).status).toBe(403);
      const again = new Request(
        "https://github.com/owner/repo.git/info/refs?service=git-receive-pack",
      );
      expect((yield* w.send(props(), again, "fifth")).status).toBe(403);
      // The first request's grant and spec; the second's grant and lease; the third's grant; the
      // fourth's and the fifth's grant and denial, each its own.
      expect(w.runners).toEqual([
        "fake-runner-key first",
        "fake-runner-key first",
        "fake-runner-key second",
        "fake-runner-key second",
        "fake-runner-key third",
        "fake-runner-key fourth",
        "fake-runner-key fourth",
        "fake-runner-key fifth",
        "fake-runner-key fifth",
      ]);
      // The proxy reads the third request's services, its references too.
      expect(w.models.map((m) => [m.who, m.tenant, m.props])).toEqual([
        ["third", "tenant-third", MODELS],
      ]);
    }),
  );

  it.effect("serves each request of a run with its own props, whatever host the run's first", () =>
    Effect.gen(function* () {
      const w = world();
      yield* w.ask(NPM, "GET", "https://registry.npmjs.org/left-pad");
      const res = yield* w.ask(JOB, "GET", "http://job.mergeloop.internal/jobs/self/spec");
      expect([res.status, yield* text(res)]).toEqual([200, "the spec"]);
      yield* w.ask(MODELS, "HEAD", "http://models.mergeloop.internal/anthropic/api/hello");
      expect(w.models.map((m) => m.props)).toEqual([MODELS]);
    }),
  );

  it.effect("keeps one sender a run: its response bytes leased once, another run's its own", () =>
    Effect.gen(function* () {
      const w = world();
      for (const p of [
        props({ host: NPM.host }),
        props({ host: NPM.host }),
        props({ host: NPM.host, nonce: "1/2" }),
        props({ host: NPM.host, key: "another-runner-key" }),
      ]) {
        const res = yield* w.ask(p, "GET", "https://registry.npmjs.org/a");
        expect(yield* text(res)).toBe("upstream");
      }
      expect(
        w.log.filter((l) => l.startsWith("bytes")).map((l) => l.split(" ").slice(1, 3)),
      ).toEqual([
        ["fake-runner-key", "1/1"],
        ["fake-runner-key", "1/2"],
        ["another-runner-key", "1/1"],
      ]);
    }),
  );

  it.effect("lets the least recently used run's sender go past SENDERS: it leases anew", () =>
    Effect.gen(function* () {
      const w = world();
      const npm = (run: number) => props({ host: NPM.host, nonce: `1/${run}` });
      const ask = (run: number) =>
        Effect.flatMap(w.ask(npm(run), "GET", `https://registry.npmjs.org/p${run}`), text);
      for (let run = 1; run <= GF.SENDERS + 1; run++) yield* ask(run);
      const leases = (run: number) =>
        w.log.filter((l) => l === `bytes fake-runner-key 1/${run} 67108864`).length;
      // Run 1's sender was let go: it leases anew, letting go of the least recently used, run 3's.
      // Run 2's, used just before, is kept.
      yield* ask(2);
      yield* ask(1);
      yield* ask(2);
      expect([leases(1), leases(2)]).toEqual([2, 1]);
    }),
  );
});

describe("a failure on the way", () => {
  const cases: ReadonlyArray<readonly [Fail, Rows.Props, string, string]> = [
    ["runner", NPM, "GET", "https://registry.npmjs.org/a"],
    ["grant", NPM, "GET", "https://registry.npmjs.org/a"],
    [
      "denied",
      props(),
      "GET",
      "https://github.com/owner/repo.git/info/refs?service=git-receive-pack",
    ],
    ["spec", JOB, "GET", "http://job.mergeloop.internal/jobs/self/spec"],
    ["models", MODELS, "POST", "http://models.mergeloop.internal/anthropic/v1/messages"],
    ["fetch", props(), "POST", "https://github.com/owner/repo.git/git-upload-pack"],
    ["fetchSync", props(), "POST", "https://github.com/owner/repo.git/git-upload-pack"],
    ["die", NPM, "GET", "https://registry.npmjs.org/a"],
    ["tagged", NPM, "GET", "https://registry.npmjs.org/a"],
    ["spaced", NPM, "GET", "https://registry.npmjs.org/a"],
  ];
  /** Where each failed, and the kind its line names: its tag, its class's name, or none it may. */
  const lines: Partial<Record<Fail, string>> = {
    runner: "stage=runner kind=Error",
    grant: "stage=runner kind=Error",
    denied: "stage=runner kind=Error",
    spec: "stage=mailbox kind=Error",
    models: "stage=models kind=unknown",
    fetch: "stage=internet kind=Error",
    fetchSync: "stage=internet kind=Error",
    die: "stage=runner kind=Error",
    tagged: "stage=runner kind=RunnerUnreachable",
    spaced: "stage=runner kind=unknown",
  };

  it.effect(
    "answers a bare 502, lets the body go, and logs where and what kind, nothing it said",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const capture = Logger.make((o) => {
          logs.push(Logger.formatLogFmt.log(o));
        });
        for (const [fail, p, method, url] of cases) {
          const w = world({ _tag: "Inject", credential: "read", token: TOKEN });
          w.fails.add(fail);
          const { s, body } = tracked(TOKEN);
          const res = yield* w
            .ask(p, method, url, method === "POST" ? { body } : {})
            .pipe(
              Effect.provideService(References.MinimumLogLevel, "All"),
              Effect.provide(Logger.layer([capture])),
            );
          expect([fail, res.status, [...res.headers], yield* text(res)]).toEqual([
            fail,
            502,
            [],
            "",
          ]);
          if (method === "POST") expect(s.cancelled, fail).toBe(true);
          expect(logs.at(-1), fail).toContain("level=ERROR");
          expect(logs.at(-1), fail).toContain(lines[fail]);
        }
        expect(logs).toHaveLength(cases.length);
        expect(logs.join("\n")).not.toContain(TOKEN);
        expect(logs.join("\n")).not.toContain("failed holding");
      }),
  );
});

/** A logger that keeps each line, and the logging it takes to see every level. */
const capturing = () => {
  const logs: Array<string> = [];
  const capture = Logger.make((o) => {
    logs.push(Logger.formatLogFmt.log(o));
  });
  const seen = <A, E, R>(e: Effect.Effect<A, E, R>) =>
    e.pipe(
      Effect.provideService(References.MinimumLogLevel, "All"),
      Effect.provide(Logger.layer([capture])),
    );
  return { logs, seen };
};

describe("a failure past the headers", () => {
  it.effect("a lease that fails ends the body, logged where and what kind", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.fails.add("bytes");
      const res = yield* seen(w.ask(NPM, "GET", "https://registry.npmjs.org/a"));
      expect(res.status).toBe(200);
      const read = yield* Effect.exit(Effect.tryPromise(() => res.text()));
      expect(Exit.isFailure(read)).toBe(true);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("level=ERROR");
      expect(logs[0]).toContain("stage=runner kind=Error");
      expect(logs.join("\n")).not.toContain(TOKEN);
    }),
  );
});

describe("a failure in the gate itself", () => {
  it.effect("in the gate itself is the gate's", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      // A request whose headers cannot be read.
      const broken = {
        method: "GET",
        url: "https://registry.npmjs.org/a",
        headers: {
          entries: () => {
            throw new Error("unreadable");
          },
        },
        body: null,
        signal: new AbortController().signal,
      } as unknown as Request;
      const res = yield* seen(w.send(NPM, broken));
      expect(res.status).toBe(502);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("stage=gate kind=Error");
    }),
  );
});

describe("a failure the container's hanging up did not make", () => {
  it.effect("is an error, though the container hung up as it failed: before the headers", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.failsAfter.grant = yield* Deferred.make<void>();
      const hangUp = new AbortController();
      const fiber = yield* Effect.forkChild(
        seen(w.ask(NPM, "GET", "https://registry.npmjs.org/a", { signal: hangUp.signal })),
      );
      yield* until(() => w.log.some((l) => l.startsWith("grant")));
      hangUp.abort();
      yield* Deferred.succeed(w.failsAfter.grant, undefined);
      expect((yield* Fiber.join(fiber)).status).toBe(502);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("level=ERROR");
      expect(logs[0]).toContain("stage=runner kind=Error");
    }),
  );

  it.effect("is an error, though the container hung up as it failed: past the headers", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.failsAfter.bytes = yield* Deferred.make<void>();
      const hangUp = new AbortController();
      const res = yield* seen(
        w.ask(NPM, "GET", "https://registry.npmjs.org/a", { signal: hangUp.signal }),
      );
      const body = res.text();
      yield* until(() => w.log.some((l) => l.startsWith("bytes")));
      hangUp.abort();
      yield* Deferred.succeed(w.failsAfter.bytes, undefined);
      expect(Exit.isFailure(yield* Effect.exit(Effect.tryPromise(() => body)))).toBe(true);
      yield* until(() => logs.length === 1);
      expect(logs[0]).toContain("level=ERROR");
      expect(logs[0]).toContain("stage=runner kind=Error");
    }),
  );
});

describe("the internet's failure as the container hangs up", () => {
  for (const [how, reason, level] of [
    ["abort", undefined, "DEBUG"],
    // A reason of the container's own: the abort is still the signal's.
    ["abort", "gone", "DEBUG"],
    // An abort error of the internet's, made as the signal aborted.
    ["fresh", undefined, "DEBUG"],
    ["own", undefined, "ERROR"],
  ] as const)
    it.effect(`is a hang-up only if it is the abort itself: ${how} ${reason ?? ""}`, () =>
      Effect.gen(function* () {
        const { logs, seen } = capturing();
        const w = world();
        w.hang.onAbort = how;
        const hangUp = new AbortController();
        const fiber = yield* Effect.forkChild(
          seen(w.ask(NPM, "GET", "https://registry.npmjs.org/a", { signal: hangUp.signal })),
        );
        yield* until(() => w.sent.length === 1);
        hangUp.abort(reason);
        expect((yield* Fiber.join(fiber)).status).toBe(502);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain(`level=${level}`);
        expect(logs[0]).toContain("stage=internet");
      }),
    );
});

describe("a failure that looks like a hang-up, with no container gone", () => {
  it.effect("an abort error of the internet's own is an error", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.hang.upstreamAbort = true;
      expect((yield* seen(w.ask(NPM, "GET", "https://registry.npmjs.org/a"))).status).toBe(502);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("level=ERROR");
      expect(logs[0]).toContain("stage=internet kind=AbortError");
    }),
  );

  it.effect("the proxy interrupting itself is an error", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.waits.modelsInterrupts = true;
      const res = yield* seen(
        w.ask(MODELS, "HEAD", "http://models.mergeloop.internal/anthropic/api/hello"),
      );
      expect(res.status).toBe(502);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("level=ERROR");
      expect(logs[0]).toContain("stage=models");
    }),
  );
});

describe("a request already stopped", () => {
  it.effect("begins no call: no runner, no internet; a hang-up, no error", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      const res = yield* seen(
        w.ask(NPM, "GET", "https://registry.npmjs.org/a", { signal: AbortSignal.abort() }),
      );
      expect(res.status).toBe(502);
      expect([w.runners, w.sent]).toEqual([[], []]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("level=DEBUG");
    }),
  );

  it.effect("stopped as its grant answers: the internet is not asked", () =>
    Effect.gen(function* () {
      const w = world();
      w.waits.grantLater = true;
      const hangUp = new AbortController();
      const fiber = yield* Effect.forkChild(
        w.ask(NPM, "GET", "https://registry.npmjs.org/a", { signal: hangUp.signal }),
      );
      yield* until(() => w.log.some((l) => l.startsWith("grant")));
      hangUp.abort();
      expect((yield* Fiber.join(fiber)).status).toBe(502);
      expect(w.sent).toEqual([]);
    }),
  );
});

describe("two responses of one run leasing at once", () => {
  it.effect("each leases with its own call: the first's hang-up leaves the second's body", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world({ _tag: "Pass" }, { lease: 4 });
      w.leases.held = true;
      const hangUp = new AbortController();
      const a = yield* seen(
        w.ask(NPM, "GET", "https://registry.npmjs.org/a", { signal: hangUp.signal }, "A"),
      );
      const b = yield* seen(w.ask(NPM, "GET", "https://registry.npmjs.org/b", {}, "B"));
      const bodies = [a.text(), b.text()];
      yield* until(() => w.leases.asked.length === 2);
      expect(w.leases.asked.map((l) => l.who)).toEqual(["A", "B"]);
      hangUp.abort();
      expect(
        yield* Effect.exit(Effect.tryPromise(() => bodies[0] as Promise<string>)),
      ).toMatchObject({
        _tag: "Failure",
      });
      w.leases.held = false;
      yield* Deferred.succeed(w.leases.asked[1]?.answer as Deferred.Deferred<boolean>, true);
      expect(yield* Effect.promise(() => bodies[1] as Promise<string>)).toBe("upstream");
      // Each lease is of the size asked for.
      expect(w.log.filter((l) => l.startsWith("bytes")).every((l) => l.endsWith(" 4"))).toBe(true);
      // The first's lease ended by its hang-up: a debug line, no error.
      yield* until(() => logs.length === 1);
      expect(logs[0]).toContain("level=DEBUG");
      expect(logs[0]).toContain("stage=runner");
      expect(logs.filter((l) => l.includes("level=ERROR"))).toEqual([]);
    }),
  );

  it.effect("one answered no while the other's lease filled the pool goes on from the pool", () =>
    Effect.gen(function* () {
      const w = world({ _tag: "Pass" }, { lease: 16 });
      w.leases.held = true;
      const a = yield* w.ask(NPM, "GET", "https://registry.npmjs.org/a", {}, "A");
      const b = yield* w.ask(NPM, "GET", "https://registry.npmjs.org/b", {}, "B");
      const bodies = [a.text(), b.text()];
      yield* until(() => w.leases.asked.length === 2);
      yield* Deferred.succeed(w.leases.asked[0]?.answer as Deferred.Deferred<boolean>, true);
      expect(yield* Effect.promise(() => bodies[0] as Promise<string>)).toBe("upstream");
      yield* Deferred.succeed(w.leases.asked[1]?.answer as Deferred.Deferred<boolean>, false);
      expect(yield* Effect.promise(() => bodies[1] as Promise<string>)).toBe("upstream");
    }),
  );
});

describe("a request interrupted, or its container gone", () => {
  it.effect("interrupted before its body is read cancels it, and is no error", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.waits.grant = true;
      const { s, body } = tracked();
      const fiber = yield* Effect.forkChild(
        seen(
          w.ask(MODELS, "POST", "http://models.mergeloop.internal/anthropic/v1/messages", { body }),
        ),
      );
      yield* until(() => w.log.some((l) => l.startsWith("grant")));
      yield* Fiber.interrupt(fiber);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(s.cancelled).toBe(true);
      expect(logs.filter((l) => l.includes("level=ERROR"))).toEqual([]);
    }),
  );

  it.effect("interrupted while the proxy works ends once the proxy's finalizers have run", () =>
    Effect.gen(function* () {
      const w = world();
      w.waits.models = true;
      const fiber = yield* Effect.forkChild(
        w.ask(MODELS, "HEAD", "http://models.mergeloop.internal/anthropic/api/hello"),
      );
      yield* until(() => w.models.length === 1);
      yield* Fiber.interrupt(fiber);
      expect([w.waits.modelsInterrupted, w.waits.modelsFinalized]).toEqual([true, true]);
    }),
  );

  it.effect("whose container hangs up stops the proxy's work, and logs no error", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world();
      w.waits.models = true;
      const hangUp = new AbortController();
      const fiber = yield* Effect.forkChild(
        seen(
          w.ask(MODELS, "HEAD", "http://models.mergeloop.internal/anthropic/api/hello", {
            signal: hangUp.signal,
          }),
        ),
      );
      yield* until(() => w.models.length === 1);
      hangUp.abort();
      const res = yield* Fiber.join(fiber);
      expect(res.status).toBe(502);
      expect(w.waits.modelsInterrupted).toBe(true);
      expect(logs.filter((l) => l.includes("level=ERROR"))).toEqual([]);
      expect(logs.some((l) => l.includes("level=DEBUG") && l.includes("stage=models"))).toBe(true);
    }),
  );
});

describe("the props a request was decoded by", () => {
  it.effect("are what the gate decides on, however a second read of them would differ", () =>
    Effect.gen(function* () {
      const w = world();
      // Props whose host reads as the registry first and as GitHub after.
      let reads = 0;
      const shifting = {
        ...NPM,
        get host() {
          reads++;
          return reads === 1 ? NPM.host : "github.com";
        },
      };
      const res = yield* w.ask(shifting, "GET", "https://registry.npmjs.org/a");
      expect(res.status).toBe(200);
      expect(w.sent.map((x) => x.url)).toEqual(["https://registry.npmjs.org/a"]);
    }),
  );
});

describe("an interrupted request's work", () => {
  it.effect("that never ends: the handler ends all the same, and says which stage did not", () =>
    Effect.gen(function* () {
      const { logs, seen } = capturing();
      const w = world({ _tag: "Pass" }, { stopWaitMs: 30 });
      w.hang.deaf = true;
      const fiber = yield* Effect.forkChild(
        seen(w.ask(NPM, "GET", "https://registry.npmjs.org/a")),
      );
      yield* until(() => w.sent.length === 1);
      yield* Fiber.interrupt(fiber);
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("level=ERROR");
      expect(logs[0]).toContain("stage=internet");
    }),
  );

  it.effect(
    "that answers as it is interrupted: the answer's body is cancelled, and waited for",
    () =>
      Effect.gen(function* () {
        const w = world();
        w.hang.late = true;
        w.hang.lateCancelMs = 30;
        const fiber = yield* Effect.forkChild(w.ask(NPM, "GET", "https://registry.npmjs.org/a"));
        yield* until(() => w.sent.length === 1);
        yield* Fiber.interrupt(fiber);
        // Ended only once the answer's cancel has.
        expect([w.hang.lateBody?.cancelled, w.hang.lateCancelled]).toEqual([true, true]);
      }),
  );

  for (const stage of ["runner", "models"] as const)
    it.effect(`that never ends, in the ${stage}: the handler ends all the same, saying so`, () =>
      Effect.gen(function* () {
        const { logs, seen } = capturing();
        const w = world({ _tag: "Pass" }, { stopWaitMs: 30 });
        if (stage === "runner") w.waits.grantDeaf = true;
        else w.waits.modelsDeaf = true;
        const fiber = yield* Effect.forkChild(
          seen(w.ask(MODELS, "HEAD", "http://models.mergeloop.internal/anthropic/api/hello")),
        );
        yield* until(() =>
          w.log.some((l) => l.startsWith(stage === "runner" ? "grant" : "models")),
        );
        yield* Fiber.interrupt(fiber);
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true);
        expect(logs).toHaveLength(1);
        expect(logs[0]).toContain("level=ERROR");
        expect(logs[0]).toContain(`stage=${stage}`);
      }),
    );

  it.effect("interrupted at any point as it starts: nothing it started goes on", () =>
    Effect.gen(function* () {
      let grants = 0;
      for (let turns = 0; turns < 8; turns++) {
        const { logs, seen } = capturing();
        const w = world();
        w.hang.on = true;
        // A grant that answers a timer's turn later: work left running would reach the internet.
        w.waits.grantLater = true;
        const fiber = yield* Effect.forkChild(
          seen(w.ask(NPM, "GET", "https://registry.npmjs.org/a")),
        );
        for (let i = 0; i < turns; i++) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        expect(Exit.hasInterrupts(yield* Fiber.await(fiber)), `${turns}`).toBe(true);
        // Time for anything left running to go on.
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 10)));
        if (w.log.some((l) => l.startsWith("grant"))) grants++;
        expect(
          w.sent.every((x) => x.signal.aborted),
          `${turns}`,
        ).toBe(true);
        expect(
          logs.filter((l) => l.includes("level=ERROR")),
          `${turns}`,
        ).toEqual([]);
      }
      // Some of them reached the grant before the interruption.
      expect(grants).toBeGreaterThan(0);
    }),
  );
});

describe("a request's body whose cancel never settles", () => {
  it.effect("holds neither the 404 nor the 502", () =>
    Effect.gen(function* () {
      const w = world();
      w.fails.add("grant");
      const stuck = () => new ReadableStream<Uint8Array>({ cancel: () => new Promise(() => {}) });
      for (const p of [{ role: "job" }, props()]) {
        const answered = yield* Effect.promise(() =>
          Promise.race([
            Effect.runPromise(
              w
                .ask(p, "POST", "https://github.com/owner/repo.git/git-upload-pack", {
                  body: stuck(),
                })
                .pipe(Effect.provideService(Who, { name: "one" })),
            ).then((res) => res.status),
            new Promise<"held">((r) => setTimeout(() => r("held"), 200)),
          ]),
        );
        expect(answered, JSON.stringify(p)).toBe(p.role === "job" && !("key" in p) ? 404 : 502);
      }
    }),
  );
});
