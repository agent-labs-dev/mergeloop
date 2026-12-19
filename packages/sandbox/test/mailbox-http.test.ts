// The mailbox over HTTP, as a container's requests reach it: who calls is the props bound to its
// intercept, a request is served only on one of its role's routes, each by its one method on its
// own host, and what it answers is the mailbox's own.
import { describe, expect, it } from "@effect/vitest";
import { Publisher } from "@mergeloop/protocol";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import { TestClock } from "effect/testing";
import * as GF from "../src/gateFetch.ts";
import * as JR from "../src/JobRunner.ts";
import * as Mailbox from "../src/mailbox.ts";
import * as H from "../src/mailboxHttp.ts";
import * as PM from "../src/publisherMailbox.ts";
import * as R from "../src/runner.ts";
import { requestOf } from "../src/testing.ts";
import { memoryWorld } from "./support/doneOnce.ts";

const props = (more: Record<string, unknown> = {}) => ({
  role: "job",
  key: "k",
  nonce: "1/1",
  host: "job.mergeloop.internal",
  repo: "o/r",
  agent: true,
  ...more,
});

/** A body the test can tell was let go of. */
const tracked = (text = "x") => {
  const s = { cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    start: (c) => c.enqueue(new TextEncoder().encode(text)),
    cancel: () => {
      s.cancelled = true;
    },
  });
  return { s, body };
};

const at = (path: string, init: RequestInit = {}) =>
  new Request(`http://job.mergeloop.internal${path}`, { duplex: "half", ...init } as RequestInit);

/** The bytes of each part stored, by its key: as the object's rows hold them. */
const stored = () => new Map<string, Uint8Array>();

/** The runner's object over `storage`, and its mailbox over HTTP. */
const mailboxOver = (w: ReturnType<typeof memoryWorld>, parts = stored()) =>
  Effect.gen(function* () {
    let n = 0;
    const runner = yield* JR.make(w.storage, w.alarm, {
      ...w.ports,
      // Each part's SHA-256 its own, and its bytes kept, for a Publisher to be served.
      parts: {
        read: () => Effect.succeed(undefined),
        put: (key, _body, length) =>
          Effect.sync(() => {
            parts.set(`${key.attempt}/${key.run}/${key.name}/${key.seq}`, new Uint8Array(length));
            return { sha256: String(++n % 10).repeat(64) };
          }),
        delete: () => Effect.void,
      },
    });
    const box: H.Box = {
      ...runner,
      uploadStream: (caller, name, length, stream) =>
        runner.upload(caller, name, length, {
          cancel: Effect.promise(() => stream.cancel().catch(() => {})),
        }),
      readStream: (k) =>
        Effect.sync(() => {
          const bytes = parts.get(`${k.attempt}/${k.run}/${k.name}/${k.seq}`);
          if (bytes === undefined) return undefined;
          return {
            length: bytes.length,
            stream: new ReadableStream<Uint8Array>({
              start: (c) => {
                c.enqueue(bytes);
                c.close();
              },
            }),
          };
        }),
    };
    return { serve: H.serve(box), runner, parts };
  });

/** The runner's object with a running JobBox over `w`, and its mailbox over HTTP. */
const runningOver = (w: ReturnType<typeof memoryWorld>) =>
  Effect.gen(function* () {
    const m = yield* mailboxOver(w);
    yield* m.runner.start(requestOf("review"));
    return { serve: m.serve, w, runner: m.runner };
  });
const running = Effect.suspend(() => runningOver(memoryWorld()));

const read = (r: Response) => Effect.promise(async () => [r.status, await r.text()] as const);

type Ask = (
  path: string,
  init?: RequestInit,
) => Effect.Effect<readonly [number, string], unknown, never>;

/** A Publisher's report through `ask`, with its length declared. */
const report = (ask: Ask, text: string) =>
  ask("/jobs/self/files/result.json", {
    method: "POST",
    body: text,
    headers: { "content-length": String(new TextEncoder().encode(text).length) },
  });

describe("the mailbox over HTTP", () => {
  it.effect("serves the JobBox its spec, once", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      expect(yield* read(yield* serve(props(), at("/jobs/self/spec")))).toEqual([200, "spec"]);
      expect(yield* read(yield* serve(props(), at("/jobs/self/spec")))).toEqual([
        410,
        "mergeloop mailbox: the spec was served",
      ]);
    }),
  );

  it.effect("takes its output files with their declared length, and done", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      yield* serve(props(), at("/jobs/self/spec"));
      const upload = (name: string, headers: Record<string, string>) =>
        serve(
          props(),
          at(`/jobs/self/files/${name}`, { method: "POST", body: tracked().body, headers }),
        );
      const [status, body] = yield* read(yield* upload("result.json", { "content-length": "1" }));
      expect([status, JSON.parse(body)]).toEqual([200, { seq: 0, sha256: "1".repeat(64) }]);
      // The mailbox's own refusals, kept.
      expect(yield* read(yield* upload("result.json", {}))).toEqual([
        411,
        "mergeloop mailbox: a length is required",
      ]);
      expect(yield* read(yield* upload("result.json", { "content-length": "0" }))).toEqual([
        400,
        "mergeloop mailbox: an empty part",
      ]);
      const [doneStatus, doneBody] = yield* read(
        yield* serve(props(), at("/jobs/self/done", { method: "POST" })),
      );
      expect([doneStatus, JSON.parse(doneBody)]).toEqual([200, { parts: 1 }]);
    }),
  );

  it.effect("answers its done before the stop it owes, which may never answer", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const hung = {
        ...w,
        ports: { ...w.ports, containers: { ...w.ports.containers, stop: () => Effect.never } },
      };
      const { serve, runner } = yield* runningOver(hung);
      yield* serve(props(), at("/jobs/self/spec"));
      yield* serve(
        props(),
        at("/jobs/self/files/result.json", {
          method: "POST",
          body: "{}",
          headers: { "content-length": "2" },
        }),
      );
      // Nothing is owed now: done's own drain is what would wait on the stop.
      yield* runner.settled;
      const [status, body] = yield* read(
        yield* serve(props(), at("/jobs/self/done", { method: "POST" })),
      );
      expect([status, JSON.parse(body)]).toEqual([200, { parts: 1 }]);
    }),
  );

  it.effect("answers as the run its props name, whatever the request says", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      const r = at("/jobs/self/spec", { headers: { "x-mergeloop-run": "1" } });
      expect(yield* read(yield* serve(props({ nonce: "1/2" }), r))).toEqual([
        404,
        "mergeloop mailbox: not this job's running container",
      ]);
    }),
  );

  it.effect("serves no route but its role's own, and lets its body go unread", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      const refused = (request: Request, p = props()) =>
        Effect.map(serve(p, request), (r) => r.status);
      for (const [path, method] of [
        ["/jobs/self/spec", "POST"],
        ["/jobs/self/done", "GET"],
        ["/jobs/self/files/other.txt", "POST"],
        ["/jobs/self/fetched", "POST"],
        ["/jobs/self/spec?x=1", "GET"],
        ["/jobs/other/spec", "GET"],
        ["/", "GET"],
      ] as const) {
        const t = tracked();
        const request = at(path, { method, ...(method === "POST" ? { body: t.body } : {}) });
        expect(yield* refused(request), `${method} ${path}`).toBe(404);
        if (method === "POST") expect(t.s.cancelled, `${method} ${path}`).toBe(true);
      }
    }),
  );

  it.effect("serves no container whose props do not name one", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      for (const p of [
        undefined,
        props({ nonce: "1" }),
        props({ nonce: "0/1" }),
        props({ nonce: "1/1/1" }),
        props({ nonce: "01/1" }),
        props({ host: "models.mergeloop.internal" }),
        props({ role: "other" }),
      ])
        expect(yield* read(yield* serve(p, at("/jobs/self/spec"))), JSON.stringify(p)).toEqual([
          404,
          "mergeloop mailbox: no such container",
        ]);
      // A Publisher asking while the record runs a JobBox: not the running Publisher.
      const publisher = props({ role: "publisher", phase: "publishing" });
      expect(yield* read(yield* serve(publisher, at("/jobs/self/spec")))).toEqual([
        404,
        "mergeloop mailbox: not this job's running Publisher",
      ]);
      // The JobBox's route `fetched` is a Publisher's only: not open to a JobBox.
      expect(
        yield* read(yield* serve(props(), at("/jobs/self/fetched", { method: "POST" }))),
      ).toEqual([404, "mergeloop mailbox: no such route"]);
    }),
  );

  it.effect(
    "refuses at its front, asking the runner nothing, what no route of the caller's takes",
    () =>
      Effect.gen(function* () {
        // A runner any request reaching it fails on: each refusal below is the front's.
        const reached = () => Effect.die("the runner was asked");
        const front = H.serve({
          spec: reached,
          uploadStream: reached,
          done: reached,
          publisher: reached,
          publisherMay: reached,
          readStream: reached,
        });
        const JOB = "http://job.mergeloop.internal/jobs/self";
        const PARTS = "http://artifacts.mergeloop.internal/jobs/self/bundle";
        const job = props();
        const publisher = (phase: string, more: Record<string, unknown> = {}) =>
          props({ role: "publisher", phase, ...more });
        const onArtifacts = { host: "artifacts.mergeloop.internal" };
        const asks: ReadonlyArray<readonly [Record<string, unknown>, string, string]> = [
          // Hosts neither of the mailbox's own.
          [props({ host: "github.com" }), "GET", "http://github.com/jobs/self/spec"],
          [props({ host: "other.internal" }), "GET", "http://other.internal/jobs/self/spec"],
          // A part only to a Publisher that is publishing.
          [publisher("preparing", onArtifacts), "GET", `${PARTS}/0`],
          [publisher("push", { ...onArtifacts, fork: "f/r" }), "GET", `${PARTS}/0`],
          // Each route by its one method: a HEAD never uses up the spec's one serving.
          [job, "HEAD", `${JOB}/spec`],
          [job, "POST", `${JOB}/spec`],
          [job, "GET", `${JOB}/done`],
          [job, "GET", `${JOB}/files/result.json`],
          [job, "PUT", `${JOB}/files/result.json`],
          [publisher("preparing"), "HEAD", `${JOB}/spec`],
          [publisher("preparing"), "GET", `${JOB}/fetched`],
          [publisher("preparing"), "PUT", `${JOB}/fetched`],
          [publisher("preparing"), "GET", `${JOB}/files/result.json`],
          [publisher("preparing"), "GET", `${JOB}/done`],
          [publisher("publishing", onArtifacts), "POST", `${PARTS}/0`],
          [publisher("publishing", onArtifacts), "HEAD", `${PARTS}/0`],
          // A part named one way only, and within the parts the mailbox stores.
          ...["0/", "0/1", "%30", String(Mailbox.PARTS_MAX), "999999999"].map(
            (index) => [publisher("publishing", onArtifacts), "GET", `${PARTS}/${index}`] as const,
          ),
        ];
        for (const [p, method, url] of asks) {
          const t = tracked();
          const init = {
            method,
            duplex: "half",
            ...(method === "POST" || method === "PUT" ? { body: t.body } : {}),
          };
          const r = yield* front(p, new Request(url, init as RequestInit));
          const [status, text] = yield* read(r);
          expect(status, `${String(p.role)} ${String(p.phase)} ${method} ${url}`).toBe(404);
          // A host neither of the mailbox's own names no container; anything else is no route.
          const own = ["job.mergeloop.internal", "artifacts.mergeloop.internal"].includes(
            String(p.host),
          );
          expect(text, url).toBe(`mergeloop mailbox: no such ${own ? "route" : "container"}`);
          if (init.body !== undefined) expect(t.s.cancelled, `${method} ${url}`).toBe(true);
        }
      }),
  );

  it.effect(
    "serves neither role the other's routes, nor a route off its host: refused unread",
    () =>
      Effect.gen(function* () {
        const JOB = "http://job.mergeloop.internal";
        const ARTIFACTS = "http://artifacts.mergeloop.internal";
        const onArtifacts = { host: "artifacts.mergeloop.internal" };
        /** Each request refused as no route, its body let go of unread, and nothing changed. */
        const refused = (
          m: Effect.Success<ReturnType<typeof mailboxOver>>,
          w: ReturnType<typeof memoryWorld>,
          asks: ReadonlyArray<readonly [ReturnType<typeof props>, string, string]>,
        ) =>
          Effect.gen(function* () {
            const before = JSON.stringify([yield* m.runner.status, w.s.owed, [...m.parts.keys()]]);
            for (const [p, method, url] of asks) {
              const t = tracked();
              const init = {
                method,
                duplex: "half",
                ...(method === "POST" ? { body: t.body } : {}),
              };
              const r = yield* m.serve(p, new Request(url, init as RequestInit));
              const what = `${p.role} ${p.host} ${method} ${url}`;
              expect(yield* read(r), what).toEqual([404, "mergeloop mailbox: no such route"]);
              if (method === "POST") expect(t.s.cancelled, what).toBe(true);
            }
            const after = JSON.stringify([yield* m.runner.status, w.s.owed, [...m.parts.keys()]]);
            expect(after).toBe(before);
          });

        // A JobBox, running: on each route only a Publisher's rows open, and its own off its host.
        const jw = memoryWorld();
        const jm = yield* mailboxOver(jw);
        yield* jm.runner.start(requestOf("review"));
        expect((yield* jm.runner.status)?.state).toBe("Running:booting");
        const job = props();
        const jobOff = props(onArtifacts);
        yield* refused(jm, jw, [
          [job, "POST", `${JOB}/jobs/self/fetched`],
          [job, "GET", `${JOB}/jobs/self/bundle/0`],
          [jobOff, "GET", `${ARTIFACTS}/jobs/self/bundle/0`],
          [jobOff, "GET", `${ARTIFACTS}/jobs/self/spec`],
          [jobOff, "POST", `${ARTIFACTS}/jobs/self/files/result.json`],
          [jobOff, "POST", `${ARTIFACTS}/jobs/self/done`],
        ]);
        // Its own route on its own host is still served: the refusals were the routes'.
        expect((yield* read(yield* jm.serve(job, at("/jobs/self/spec"))))[0]).toBe(200);

        // A Publisher, preparing: on each route only a JobBox's rows open, its own off their host,
        // and a part named any way but one.
        const pw = memoryWorld();
        const pm = yield* mailboxOver(pw);
        yield* pm.runner.start(requestOf("rebase"));
        const asks: Array<readonly [ReturnType<typeof props>, string, string]> = [];
        for (const phase of ["preparing", "publishing"] as const) {
          const publisher = props({ role: "publisher", phase });
          const off = props({ role: "publisher", phase, ...onArtifacts });
          for (const name of ["result.bundle", "review.json", "answer.md"])
            asks.push([publisher, "POST", `${JOB}/jobs/self/files/${name}`]);
          asks.push(
            [publisher, "GET", `${JOB}/jobs/self/bundle/0`],
            [off, "GET", `${ARTIFACTS}/jobs/self/spec`],
            [off, "POST", `${ARTIFACTS}/jobs/self/fetched`],
            [off, "POST", `${ARTIFACTS}/jobs/self/files/result.json`],
            [off, "POST", `${ARTIFACTS}/jobs/self/done`],
          );
          for (const index of ["", "00", "01", "1e1", "+1", "1.0", "0x1", "-0", "1234567890"])
            asks.push([off, "GET", `${ARTIFACTS}/jobs/self/bundle/${index}`]);
        }
        yield* refused(pm, pw, asks);
      }),
  );

  it.effect(
    "serves an honest Publisher in preparing its whole sequence, each call answered 200",
    () =>
      Effect.gen(function* () {
        const w = memoryWorld();
        const m = yield* mailboxOver(w);
        yield* m.runner.start(requestOf("rebase"));
        const p = props({ role: "publisher", phase: "preparing" });
        const ask = (path: string, init?: RequestInit) =>
          Effect.flatMap(m.serve(p, at(path, init)), read);
        const state = Effect.map(m.runner.status, (s) => s?.state);
        expect(yield* state).toBe("Preparing:booting");
        const [status, body] = yield* ask("/jobs/self/spec");
        expect([status, JSON.parse(body)]).toMatchObject([200, { phase: "preparing", pr: 5 }]);
        expect(yield* ask("/jobs/self/fetched", { method: "POST" })).toEqual([200, "{}"]);
        // Fetched owes nothing: the machine only marks the phase fetched.
        yield* m.runner.settled;
        expect(yield* state).toBe("Preparing:working");
        expect(w.s.owed).toEqual([]);
        expect(yield* report(ask, '{"_tag":"Conflict"}')).toEqual([200, "{}"]);
        // Answered as the transaction recorded it: the stop it owes runs after.
        yield* m.runner.settled;
        expect(yield* state).toBe("Running:booting");
        // Its done, once the phase has moved on: it changes nothing, and is answered.
        expect(yield* ask("/jobs/self/done", { method: "POST" })).toEqual([200, "{}"]);
        expect(yield* ask("/jobs/self/done", { method: "POST" })).toEqual([200, "{}"]);
        expect(yield* state).toBe("Running:booting");
      }),
  );

  it.effect("answers a Publisher's report before the stop it owes, which may never answer", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const hung = {
        ...w,
        ports: { ...w.ports, containers: { ...w.ports.containers, stop: () => Effect.never } },
      };
      const pub = yield* mailboxOver(hung);
      yield* pub.runner.start(requestOf("rebase"));
      const p = props({ role: "publisher", phase: "preparing" });
      const ask: Ask = (path, init) => Effect.flatMap(pub.serve(p, at(path, init)), read);
      yield* ask("/jobs/self/fetched", { method: "POST" });
      expect(yield* report(ask, '{"_tag":"Conflict"}')).toEqual([200, "{}"]);
      expect(yield* ask("/jobs/self/done", { method: "POST" })).toEqual([200, "{}"]);
    }),
  );

  it.effect("serves the spec again before fetched, across an eviction, and none after", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const first = yield* mailboxOver(w);
      yield* first.runner.start(requestOf("rebase"));
      const p = props({ role: "publisher", phase: "preparing" });
      expect((yield* first.serve(p, at("/jobs/self/spec"))).status).toBe(200);
      const second = yield* mailboxOver(w);
      expect((yield* second.serve(p, at("/jobs/self/spec"))).status).toBe(200);
      yield* second.serve(p, at("/jobs/self/fetched", { method: "POST" }));
      for (const [path, method] of [
        ["/jobs/self/spec", "GET"],
        ["/jobs/self/fetched", "POST"],
      ] as const)
        expect(yield* read(yield* second.serve(p, at(path, { method }))), path).toEqual([
          409,
          "mergeloop mailbox: the spec was fetched",
        ]);
    }),
  );

  it.effect("serves no call of another phase, run or attempt, nor past its time", () =>
    Effect.gen(function* () {
      const w = memoryWorld();
      const m = yield* mailboxOver(w);
      yield* m.runner.start(requestOf("rebase"));
      const ask = (q: Record<string, unknown>, path: string, method = "GET") =>
        Effect.flatMap(m.serve(props({ role: "publisher", ...q }), at(path, { method })), read);
      // The record prepares: a publishing call is not its phase's; a push is not run.
      expect(yield* ask({ phase: "publishing" }, "/jobs/self/spec")).toEqual([
        409,
        "mergeloop mailbox: not this phase's call",
      ]);
      for (const [path, method] of [
        ["/jobs/self/spec", "GET"],
        ["/jobs/self/fetched", "POST"],
        ["/jobs/self/done", "POST"],
      ] as const)
        expect(yield* ask({ phase: "push", fork: "f/r" }, path, method), path).toEqual([
          404,
          "mergeloop mailbox: a push is not run yet",
        ]);
      for (const nonce of ["1/9", "2/1"])
        expect((yield* ask({ phase: "preparing", nonce }, "/jobs/self/fetched", "POST"))[0]).toBe(
          404,
        );
      expect(yield* m.runner.status).toMatchObject({ state: "Preparing:booting" });
      yield* TestClock.adjust(R.BOOT_MS);
      expect(yield* ask({ phase: "preparing" }, "/jobs/self/spec")).toEqual([
        410,
        "mergeloop mailbox: the run is past its time",
      ]);
    }),
  );

  it.effect(
    "serves an honest Publisher in publishing its whole sequence, its bundle only once fetched and before its report, across an eviction",
    () =>
      Effect.gen(function* () {
        const w = memoryWorld();
        const parts = stored();
        const first = yield* mailboxOver(w, parts);
        yield* first.runner.start(requestOf("fix"));
        const job = props();
        yield* first.serve(job, at("/jobs/self/spec"));
        const upload = (name: string, length: number) =>
          first.serve(
            job,
            at(`/jobs/self/files/${name}`, {
              method: "POST",
              body: new Uint8Array(length),
              headers: { "content-length": String(length) },
            }),
          );
        yield* upload("result.json", 10);
        yield* upload("result.bundle", 300);
        yield* upload("result.bundle", 200);
        yield* first.serve(job, at("/jobs/self/done", { method: "POST" }));
        yield* first.runner.settled;
        // Evicted between the JobBox's done and the Publisher's start: another instance serves it.
        const m = yield* mailboxOver(w, parts);
        const state = Effect.map(m.runner.status, (s) => s?.state);
        expect(yield* state).toBe("Publishing:booting");
        const p = props({ role: "publisher", phase: "publishing", nonce: "1/2" });
        const ask: Ask = (path, init) => Effect.flatMap(m.serve(p, at(path, init)), read);
        const art = { ...p, host: "artifacts.mergeloop.internal" };
        const part = (i: string, q = art) =>
          m.serve(q, new Request(`http://artifacts.mergeloop.internal/jobs/self/bundle/${i}`));
        const [status, body] = yield* ask("/jobs/self/spec");
        expect(status).toBe(200);
        expect(JSON.parse(body).parts).toEqual(["2".repeat(64), "3".repeat(64)]);
        // The bundle is the attempt's own JobBox's: another attempt's box serves none.
        expect(JR.bundleParts(w.s.box, 1)).toHaveLength(2);
        expect(JR.bundleParts(w.s.box, 2)).toEqual([]);
        // Not before fetched: its read window is open until then.
        expect(yield* read(yield* part("0"))).toEqual([
          409,
          "mergeloop mailbox: the spec was not fetched",
        ]);
        expect(yield* ask("/jobs/self/fetched", { method: "POST" })).toEqual([200, "{}"]);
        expect(yield* state).toBe("Publishing:working");
        const zero = yield* part("0");
        expect([zero.status, zero.headers.get("content-length")]).toEqual([200, "300"]);
        const one = yield* part("1");
        expect([one.status, one.headers.get("content-length")]).toEqual([200, "200"]);
        expect((yield* part("2")).status).toBe(404);
        for (const q of [
          { ...art, nonce: "1/3" },
          { ...art, nonce: "2/2" },
          { ...props(), host: art.host },
          p,
        ])
          expect((yield* part("0", q)).status, JSON.stringify(q)).toBe(404);
        const created = JSON.stringify({ _tag: "Created", created: "c".repeat(40) });
        expect(yield* report(ask, created)).toEqual([200, "{}"]);
        // Nor a part, nor a second report, once it has reported.
        expect(yield* read(yield* part("0"))).toEqual([
          409,
          "mergeloop mailbox: the report was made",
        ]);
        expect(yield* report(ask, created)).toEqual([
          409,
          "mergeloop mailbox: the report was made",
        ]);
        yield* m.runner.settled;
        expect(yield* state).not.toMatch(/^Publishing/);
        expect(yield* ask("/jobs/self/done", { method: "POST" })).toEqual([200, "{}"]);
      }),
  );

  it.effect(
    "reads no report's body before its caller and phase are judged, and holds each to its length",
    () =>
      Effect.gen(function* () {
        const m = yield* mailboxOver(memoryWorld());
        yield* m.runner.start(requestOf("rebase"));
        const p = props({ role: "publisher", phase: "preparing" });
        yield* m.serve(p, at("/jobs/self/spec"));
        // A stranger's report: refused at once, its body cancelled unread.
        const stalled = { cancelled: false };
        const never = new ReadableStream<Uint8Array>({
          cancel: () => {
            stalled.cancelled = true;
          },
        });
        const stranger = yield* m.serve(
          props({ role: "publisher", phase: "preparing", nonce: "9/9" }),
          at("/jobs/self/files/result.json", {
            method: "POST",
            body: never,
            headers: { "content-length": "19" },
          }),
        );
        expect([stranger.status, stalled.cancelled]).toEqual([404, true]);
        const push = yield* m.serve(
          props({ role: "publisher", phase: "push", fork: "f/r" }),
          at("/jobs/self/files/result.json", {
            method: "POST",
            body: "x",
            headers: { "content-length": "1" },
          }),
        );
        expect(push.status).toBe(404);
        yield* m.serve(p, at("/jobs/self/fetched", { method: "POST" }));
        const send = (body: string | ReadableStream<Uint8Array>, headers: Record<string, string>) =>
          Effect.flatMap(
            m.serve(p, at("/jobs/self/files/result.json", { method: "POST", body, headers })),
            read,
          );
        expect(yield* send("{}", {})).toEqual([411, "mergeloop mailbox: a length is required"]);
        expect(yield* send('{"_tag":"Conflict"}', { "content-length": "5" })).toEqual([
          400,
          "mergeloop mailbox: a body past its length",
        ]);
        expect(yield* send("{}", { "content-length": "19" })).toEqual([
          400,
          "mergeloop mailbox: a body short of its length",
        ]);
        const broken = new ReadableStream<Uint8Array>({
          pull: (c) => c.error(new Error("reset")),
        });
        expect(yield* send(broken, { "content-length": "19" })).toEqual([
          400,
          "mergeloop mailbox: the body broke off",
        ]);
        expect(yield* m.runner.status).toMatchObject({ state: "Preparing:working" });
      }),
  );

  it.effect(
    "refuses a report past its bound by its declared length, or not UTF-8, and lets fetched's body go",
    () =>
      Effect.gen(function* () {
        const m = yield* mailboxOver(memoryWorld());
        yield* m.runner.start(requestOf("rebase"));
        const p = props({ role: "publisher", phase: "preparing" });
        // Fetched takes no body: what it is sent is let go unread.
        const t = tracked();
        const fetched = yield* m.serve(
          p,
          at("/jobs/self/fetched", { method: "POST", body: t.body }),
        );
        expect([fetched.status, t.s.cancelled]).toEqual([200, true]);
        // Past the bound by what it declares: refused before a byte is read.
        const big = tracked();
        const past = yield* m.serve(
          p,
          at("/jobs/self/files/result.json", {
            method: "POST",
            body: big.body,
            headers: { "content-length": String(Publisher.REPORT_MAX + 1) },
          }),
        );
        expect([yield* read(past), big.s.cancelled]).toEqual([
          [413, `mergeloop mailbox: a report past ${Publisher.REPORT_MAX} bytes`],
          true,
        ]);
        const bad = new Uint8Array([0x7b, 0xff, 0x7d]);
        const notUtf8 = yield* m.serve(
          p,
          at("/jobs/self/files/result.json", {
            method: "POST",
            body: bad,
            headers: { "content-length": "3" },
          }),
        );
        expect(yield* read(notUtf8)).toEqual([400, "mergeloop mailbox: the report is not UTF-8"]);
        expect(yield* m.runner.status).toMatchObject({ state: "Preparing:working" });
      }),
  );

  it.effect("reads at most a few reports at once", () =>
    Effect.gen(function* () {
      const m = yield* mailboxOver(memoryWorld());
      yield* m.runner.start(requestOf("rebase"));
      const p = props({ role: "publisher", phase: "preparing" });
      yield* m.serve(p, at("/jobs/self/spec"));
      yield* m.serve(p, at("/jobs/self/fetched", { method: "POST" }));
      const stalled = () =>
        at("/jobs/self/files/result.json", {
          method: "POST",
          body: new ReadableStream<Uint8Array>(),
          headers: { "content-length": "19" },
        });
      for (let i = 0; i < H.REPORT_READS; i++) yield* Effect.forkDetach(m.serve(p, stalled()));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      // One more is refused, its body let go unread.
      const t = tracked();
      const more = at("/jobs/self/files/result.json", {
        method: "POST",
        body: t.body,
        headers: { "content-length": "19" },
      });
      expect(yield* read(yield* m.serve(p, more))).toEqual([
        429,
        "mergeloop mailbox: reports in flight",
      ]);
      expect(t.s.cancelled).toBe(true);
    }),
  );

  it.effect("lets a report's body go when its request is, and reads none already taken", () =>
    Effect.gen(function* () {
      const m = yield* mailboxOver(memoryWorld());
      yield* m.runner.start(requestOf("rebase"));
      const p = props({ role: "publisher", phase: "preparing" });
      yield* m.serve(p, at("/jobs/self/fetched", { method: "POST" }));
      const s = { cancelled: false };
      const stalled = at("/jobs/self/files/result.json", {
        method: "POST",
        body: new ReadableStream<Uint8Array>({
          cancel: () => {
            s.cancelled = true;
          },
        }),
        headers: { "content-length": "19" },
      });
      const fiber = yield* Effect.forkDetach(m.serve(p, stalled));
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      for (let i = 0; i < 20 && !s.cancelled; i++) yield* Effect.yieldNow;
      expect(s.cancelled).toBe(true);
      // A body some reader has already: refused, not a death.
      const taken = at("/jobs/self/files/result.json", {
        method: "POST",
        body: '{"_tag":"Conflict"}',
        headers: { "content-length": "19" },
      });
      taken.body?.getReader();
      expect(yield* read(yield* m.serve(p, taken))).toEqual([
        400,
        "mergeloop mailbox: the body broke off",
      ]);
      expect(yield* m.runner.status).toMatchObject({ state: "Preparing:working" });
    }),
  );

  it.effect("cancels a part's stream stored short of its length", () =>
    Effect.gen(function* () {
      const s = { cancelled: false };
      const short = {
        publisher: () =>
          Effect.succeed({
            _tag: "Part",
            key: { attempt: 1, run: 1, name: "result.bundle", seq: 0 },
            part: { name: "result.bundle", seq: 0, length: 2, sha256: "a".repeat(64) },
          }),
        readStream: () =>
          Effect.succeed({
            length: 1,
            stream: new ReadableStream<Uint8Array>({
              cancel: () => {
                s.cancelled = true;
              },
            }),
          }),
      } as unknown as H.Box;
      const p = props({
        role: "publisher",
        phase: "publishing",
        host: "artifacts.mergeloop.internal",
      });
      const r = yield* H.serve(short)(
        p,
        new Request("http://artifacts.mergeloop.internal/jobs/self/bundle/0"),
      );
      expect([r.status, s.cancelled]).toEqual([502, true]);
    }),
  );

  it.effect("lets go of a part's stream read after the request's signal aborted", () =>
    Effect.gen(function* () {
      const s = { cancelled: false };
      const hangUp = new AbortController();
      const late = {
        publisher: () =>
          Effect.succeed({
            _tag: "Part",
            key: { attempt: 1, run: 1, name: "result.bundle", seq: 0 },
            part: { name: "result.bundle", seq: 0, length: 1, sha256: "a".repeat(64) },
          }),
        // The container hangs up as the part is read.
        readStream: () =>
          Effect.sync(() => {
            hangUp.abort();
            return {
              length: 1,
              stream: new ReadableStream<Uint8Array>({
                cancel: () => {
                  s.cancelled = true;
                },
              }),
            };
          }),
      } as unknown as H.Box;
      const p = props({
        role: "publisher",
        phase: "publishing",
        host: "artifacts.mergeloop.internal",
      });
      const r = yield* H.serve(late)(
        p,
        new Request("http://artifacts.mergeloop.internal/jobs/self/bundle/0", {
          signal: hangUp.signal,
        }),
      );
      expect([r.body === null || r.status !== 200, s.cancelled]).toEqual([true, true]);
    }),
  );

  /** A gate over a runner whose part read is a call to it: it answers when `answer` says. */
  const partGate = (answer: Promise<void>) => {
    const s = { cancelled: false, reads: 0 };
    const asked = Promise.withResolvers<void>();
    const part = {
      _tag: "Part",
      key: { attempt: 1, run: 1, name: "result.bundle", seq: 0 },
      part: { name: "result.bundle", seq: 0, length: 1, sha256: "a".repeat(64) },
    };
    const runner = {
      grant: () => Effect.succeed({ _tag: "Pass" }),
      responseBytes: () => Effect.succeed(true),
      denied: () => Effect.succeed(true),
      publisher: () => Effect.succeed(part),
      publisherMay: () => Effect.succeed(undefined),
      // The object's read, as a call to it is: interruptible, answering when it answers.
      readStream: () =>
        Effect.tryPromise(async () => {
          s.reads += 1;
          asked.resolve();
          await answer;
          return {
            length: 1,
            stream: new ReadableStream<Uint8Array>({
              cancel: () => {
                s.cancelled = true;
              },
            }),
          };
        }),
    } as unknown as GF.Runner<never>;
    const gate = GF.make<never, never>({
      runner: () => Effect.succeed(runner),
      models: () => Effect.die("not asked"),
      fetch: () => Promise.reject(new Error("no internet here")),
      stopWaitMs: 50,
    });
    const hangUp = new AbortController();
    const served = gate(
      props({ role: "publisher", phase: "publishing", host: "artifacts.mergeloop.internal" }),
      new Request("http://artifacts.mergeloop.internal/jobs/self/bundle/0", {
        signal: hangUp.signal,
      }),
    );
    return { s, asked: asked.promise, hangUp, served };
  };
  const turn = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

  it.live(
    "through the gate fetch, cancels a part's stream read back after the container hung up",
    () =>
      Effect.gen(function* () {
        const answer = Promise.withResolvers<void>();
        const g = partGate(answer.promise);
        const serving = yield* Effect.forkChild(g.served);
        yield* Effect.promise(() => g.asked);
        g.hangUp.abort();
        // A timer's turn: the gate gives up the work; then the call answers.
        yield* turn(5);
        answer.resolve();
        yield* turn(20);
        yield* Fiber.await(serving);
        expect([g.s.reads, g.s.cancelled]).toEqual([1, true]);
      }),
  );

  it.live(
    "through the gate fetch, ends within the stop bound after a hang-up, a part's read never answering",
    () =>
      Effect.gen(function* () {
        const logs: Array<string> = [];
        const capture = Logger.make((o) => {
          logs.push(Logger.formatLogFmt.log(o));
        });
        const answer = Promise.withResolvers<void>();
        const g = partGate(answer.promise);
        const serving = yield* Effect.forkChild(
          g.served.pipe(
            Effect.provideService(References.MinimumLogLevel, "All"),
            Effect.provide(Logger.layer([capture])),
          ),
        );
        yield* Effect.promise(() => g.asked);
        g.hangUp.abort();
        // The bound is 50 ms: the request ends well within ten times that.
        const ended = yield* Effect.timeoutOption(Fiber.await(serving), 500);
        expect(ended._tag).toBe("Some");
        // A hang-up, as such: a bare 502, its line a debug one, none an error.
        const exit = ended._tag === "Some" ? ended.value : undefined;
        expect(exit?._tag === "Success" ? exit.value.status : undefined).toBe(502);
        expect(logs.some((l) => l.includes("level=DEBUG"))).toBe(true);
        expect(logs.filter((l) => l.includes("level=ERROR"))).toEqual([]);
        // The read answers only after the bound: what it hands back is let go of all the same.
        answer.resolve();
        yield* turn(20);
        expect([g.s.reads, g.s.cancelled]).toEqual([1, true]);
      }),
  );

  it.effect("asks for no part's stream once the request is given up", () =>
    Effect.gen(function* () {
      const s = { reads: 0 };
      const box = {
        publisher: () =>
          Effect.succeed({
            _tag: "Part",
            key: { attempt: 1, run: 1, name: "result.bundle", seq: 0 },
            part: { name: "result.bundle", seq: 0, length: 1, sha256: "a".repeat(64) },
          }),
        readStream: () =>
          Effect.sync(() => {
            s.reads += 1;
            return { length: 1, stream: new ReadableStream<Uint8Array>() };
          }),
      } as unknown as H.Box;
      const gone = new AbortController();
      gone.abort();
      const r = yield* H.serve(box)(
        props({ role: "publisher", phase: "publishing", host: "artifacts.mergeloop.internal" }),
        new Request("http://artifacts.mergeloop.internal/jobs/self/bundle/0", {
          signal: gone.signal,
        }),
      );
      expect([r.status === 200, s.reads]).toEqual([false, 0]);
    }),
  );

  it("judges each Publisher's call against the record alone", () => {
    const job = (phase: Record<string, unknown>, runs = 1, attempt = 1) =>
      ({ attempt, acceptedAt: 0, runs, phase }) as unknown as R.Job;
    const box = { run: 1, bootDeadline: 60_000, deadline: 60_000, starts: 0 };
    const caller = { attempt: 1, run: 1 };
    const judged = (j: R.Job, call: PM.Call, phase: "preparing" | "publishing" = "publishing") => {
      const v = PM.judge(j, caller, phase, call, 0);
      return v._tag === "Allowed" ? "allowed" : `${v.status} ${v.reason}`;
    };
    const calls: ReadonlyArray<PM.Call> = ["spec", "fetched", "part", "report", "done"];
    const of = (j: R.Job) => Object.fromEntries(calls.map((c) => [c, judged(j, c)]));
    expect(of(job({ _tag: "Publishing", ...box, fetched: false }))).toEqual({
      spec: "allowed",
      fetched: "allowed",
      part: "409 the spec was not fetched",
      report: "409 the spec was not fetched",
      done: "allowed",
    });
    expect(of(job({ _tag: "Publishing", ...box, fetched: true }))).toEqual({
      spec: "409 the spec was fetched",
      fetched: "409 the spec was fetched",
      part: "allowed",
      report: "allowed",
      done: "allowed",
    });
    const ending = { _tag: "Rejected", reason: "r" };
    expect(of(job({ _tag: "Publishing", ...box, fetched: true, ending }))).toEqual({
      spec: "409 the spec was fetched",
      fetched: "409 the spec was fetched",
      part: "409 the report was made",
      report: "409 the report was made",
      done: "allowed",
    });
    const preparing = job({ _tag: "Preparing", ...box, fetched: true });
    expect(judged(preparing, "part", "preparing")).toBe("404 no bundle to prepare");
    expect(judged(preparing, "report", "preparing")).toBe("allowed");
    // Done: a run of the record's attempt up to its last, whatever its phase has become.
    const moved = job({ _tag: "Notifying", attempts: 0 }, 2);
    expect(judged(moved, "done")).toBe("allowed");
    expect(PM.judge(moved, { attempt: 1, run: 2 }, "publishing", "done", 0)._tag).toBe("Allowed");
    for (const run of [0, 3])
      expect(
        PM.judge(moved, { attempt: 1, run }, "publishing", "done", 0),
        String(run),
      ).toMatchObject({ status: 404 });
    expect(
      PM.judge(job({ _tag: "Notifying" }, 2, 2), caller, "publishing", "done", 0),
    ).toMatchObject({
      status: 404,
    });
    expect(judged(moved, "report")).toBe("404 not this job's running Publisher");
  });

  it.effect("serves only its own host over the internal scheme, in one framing", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      for (const url of [
        "https://job.mergeloop.internal/jobs/self/spec",
        "http://elsewhere.test/jobs/self/spec",
        "http://job.mergeloop.internal:8080/jobs/self/spec",
        "http://job.mergeloop.internal/jobs/self/spec#x",
        "http://job.mergeloop.internal/jobs/self/spec?",
      ])
        expect((yield* serve(props(), new Request(url))).status, url).toBe(404);
      const chunked = at("/jobs/self/spec", { headers: { "transfer-encoding": "chunked" } });
      expect(yield* read(yield* serve(props(), chunked))).toEqual([
        404,
        "mergeloop mailbox: one framing only: a declared length",
      ]);
      // Still served as it should be.
      expect((yield* serve(props(), at("/jobs/self/spec"))).status).toBe(200);
    }),
  );

  it.effect("reads a declared length of more than 15 digits as too large, never as a number", () =>
    Effect.gen(function* () {
      const { serve } = yield* running;
      yield* serve(props(), at("/jobs/self/spec"));
      const big = (length: string) =>
        serve(
          props(),
          at("/jobs/self/files/result.json", {
            method: "POST",
            body: new Uint8Array(1),
            headers: { "content-length": length },
          }),
        );
      expect(yield* read(yield* big("9999999999999999"))).toEqual([
        413,
        "mergeloop mailbox: a part past 16 MiB",
      ]);
      expect((yield* big("999999999999999")).status).toBe(413);
    }),
  );

  it("names a container's run in its nonce, and reads it back", () => {
    expect(H.nonceOf({ attempt: 3, run: 7 })).toBe("3/7");
    expect(H.callerOf("3/7")).toEqual({ attempt: 3, run: 7 });
    for (const bad of ["3", "3/", "/7", "3/7/1", "0/7", "3/0", "a/7", " 3/7", "3/7 "])
      expect(H.callerOf(bad), bad).toBeUndefined();
  });
});
