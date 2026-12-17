// The mailbox over HTTP, as a container's requests reach it: who calls is the props bound to its
// intercept, a request is served only on a route the gate's rows open to them, and what it answers
// is the mailbox's own.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as JR from "../src/JobRunner.ts";
import * as H from "../src/mailboxHttp.ts";
import { memoryWorld } from "./support/doneOnce.ts";
import { requestOf } from "./support/request.ts";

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

/** The runner's object with a running JobBox over `w`, and its mailbox over HTTP. */
const runningOver = (w: ReturnType<typeof memoryWorld>) =>
  Effect.gen(function* () {
    const runner = yield* JR.make(w.storage, w.alarm, w.ports);
    yield* runner.start(requestOf("review"));
    const box: H.Box = {
      spec: runner.spec,
      done: runner.done,
      uploadStream: (caller, name, length, stream) =>
        runner.upload(caller, name, length, {
          cancel: Effect.promise(() => stream.cancel().catch(() => {})),
        }),
    };
    return { serve: H.serve(box), w, runner };
  });
const running = Effect.suspend(() => runningOver(memoryWorld()));

const read = (r: Response) => Effect.promise(async () => [r.status, await r.text()] as const);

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
      expect([status, JSON.parse(body)]).toEqual([200, { seq: 0, sha256: "s" }]);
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

  it.effect("serves no route the gate's rows do not open, and lets its body go unread", () =>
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

  it.effect("serves no container whose props do not name one, nor a Publisher yet", () =>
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
      // A Publisher's route, asked by a Publisher: not served by this handler yet.
      const publisher = props({ role: "publisher", phase: "publishing" });
      expect(yield* read(yield* serve(publisher, at("/jobs/self/spec")))).toEqual([
        404,
        "mergeloop mailbox: a Publisher's mailbox is not served",
      ]);
      // The JobBox's route `fetched` is a Publisher's only: not open to a JobBox.
      expect(
        yield* read(yield* serve(props(), at("/jobs/self/fetched", { method: "POST" }))),
      ).toEqual([404, "mergeloop mailbox: no such route"]);
    }),
  );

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
