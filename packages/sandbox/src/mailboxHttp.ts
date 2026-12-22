// The mailbox over HTTP: what a container's request to `job.mergeloop.internal` becomes, once the
// gate has sent it on. The one place a container speaks to the runner directly, so it takes nothing
// from the container but the request itself:
// - who calls is the props the platform bound to the container's intercept: its role, and its
//   attempt and run (the nonce, `<attempt>/<run>`), never anything the request says;
// - a request is served only on one of its role's routes, each on its own host: the bundle's
//   parts on the artifacts host, every other route on the mailbox's own; anything else is a 404,
//   its body cancelled unread. The gate's rows open no more than this, and are not checked again;
// - each route is one of the mailbox's calls, and what it answers is the mailbox's: its refusals
//   keep their status and reason;
// - an upload streams its body into the runner's object, with the length the request declares,
//   which the mailbox bounds; a body is never read here.
//
// Each role's routes are its own: a JobBox's spec, output files and done; a Publisher's spec,
// fetched, report and done, and in its publishing phase the bundle's parts on the artifacts host.
// A route of one role is never served to the other: the props' role picks the routes served.
//
// A Publisher's report is its `result.json`, at most `REPORT_MAX` bytes, its declared length
// required, read whole here and decoded as its phase's report (`Publisher.decodePrepareReport`,
// `decodePublishReport`) before it is the machine's event. Its spec and its bundle are written and
// looked up by the runner from the record (`JobRunner.ts`), never from what the Publisher sends.
import { Gate, Rows } from "@mergeloop/gate";
import { PARTS_MAX, Publisher, RESULT_FILE } from "@mergeloop/protocol";
import * as Effect from "effect/Effect";
import type * as JR from "./JobRunner.ts";
import type * as Mailbox from "./mailbox.ts";
import type * as PM from "./publisherMailbox.ts";

/** The runner's mailbox calls, as its object serves them; each may fail with `E`, needing `R`. */
export interface Box<E = never, R = never> {
  readonly spec: (caller: Mailbox.Caller) => Effect.Effect<Mailbox.Answer, E, R>;
  readonly uploadStream: (
    caller: Mailbox.Caller,
    name: string,
    length: number | undefined,
    stream: ReadableStream<Uint8Array>,
  ) => Effect.Effect<Mailbox.Answer, E, R>;
  readonly done: (caller: Mailbox.Caller) => Effect.Effect<Mailbox.Answer, E, R>;
  /** A Publisher's call, judged and done by its sequence (`publisherMailbox.ts`). */
  readonly publisher: (
    caller: Mailbox.Caller,
    phase: Rows.Phase | undefined,
    call: JR.PublisherCall,
  ) => Effect.Effect<JR.PublisherAnswer, E, R>;
  /** Whether a Publisher's call would be taken now; changes nothing. */
  readonly publisherMay: (
    caller: Mailbox.Caller,
    phase: Rows.Phase | undefined,
    call: PM.Call,
  ) => Effect.Effect<PM.Refusal | undefined, E, R>;
  /** A stored part's bytes, streamed a chunk at a time as they are read from its rows; or none. */
  readonly readStream: (
    key: Mailbox.PartKey,
  ) => Effect.Effect<
    { readonly length: number; readonly stream: ReadableStream<Uint8Array> } | undefined,
    E,
    R
  >;
}

/** The attempt and run a nonce names: `<attempt>/<run>`, each a whole number from 1, nothing else. */
export const callerOf = (nonce: string): Mailbox.Caller | undefined => {
  const m = /^([1-9][0-9]{0,8})\/([1-9][0-9]{0,8})$/.exec(nonce);
  return m === null ? undefined : { attempt: Number(m[1]), run: Number(m[2]) };
};

/** The nonce a container of `caller` is started with. */
export const nonceOf = (caller: Mailbox.Caller): string => `${caller.attempt}/${caller.run}`;

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** Not served: the request's body let go of unread. */
const notFound = (request: Request, why: string) =>
  Effect.promise(async () => {
    await request.body?.cancel().catch(() => {});
    return text(404, `mergeloop mailbox: ${why}`);
  });

/** What the mailbox answered, as the container is told it. */
export const responseOf = (a: Mailbox.Answer): Response => {
  switch (a._tag) {
    case "Spec":
      return new Response(a.body, { status: 200, headers: { "content-type": "application/json" } });
    case "Stored":
      return json({ seq: a.part.seq, sha256: a.part.sha256 });
    case "Done":
      return json({ parts: a.parts.length });
    case "Refused":
      return text(a.status, `mergeloop mailbox: ${a.reason}`);
  }
};

/**
 * `body` as a stream that says its whole length. workerd sends a stream's `content-length` only
 * when the stream says it (`expectedLength`, its own option, which a variable carries past the DOM
 * type); without it the header is dropped and the body goes out chunked. Node ignores it.
 */
const sized = (body: ReadableStream<Uint8Array>, length: number) => {
  const reader = body.getReader();
  const source = {
    expectedLength: length,
    async pull(out: ReadableStreamDefaultController<Uint8Array>) {
      const next = await reader.read();
      if (next.done) out.close();
      else out.enqueue(next.value);
    },
    cancel: (reason: unknown) => reader.cancel(reason),
  };
  return new ReadableStream<Uint8Array>(source);
};

const FILES = "/jobs/self/files/";
const BUNDLE = "/jobs/self/bundle/";

/** The hosts this serves: the mailbox's, and the artifacts' for a Publisher's bundle. */
const HOSTS: ReadonlyArray<string> = [Rows.INTERNAL.job, Rows.INTERNAL.artifacts];

/**
 * `request`'s body, whole, within `max` bytes and its declared length; else why not. Read as it
 * arrives, never held past what came: a body that breaks off is refused, and its reader is let go
 * then, or when the request is.
 */
const bodyWithin = (request: Request, max: number) =>
  Effect.promise(async (signal): Promise<Uint8Array | { status: number; reason: string }> => {
    const length = lengthOf(request);
    if (length === undefined) {
      await request.body?.cancel().catch(() => {});
      return { status: 411, reason: "a length is required" };
    }
    if (length > max) {
      await request.body?.cancel().catch(() => {});
      return { status: 413, reason: `a report past ${max} bytes` };
    }
    const chunks: Array<Uint8Array> = [];
    let at = 0;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const cancel = () => void reader?.cancel().catch(() => {});
    signal.addEventListener("abort", cancel, { once: true });
    try {
      reader = request.body?.getReader();
      while (reader !== undefined) {
        const next = await reader.read();
        if (next.done) break;
        if (at + next.value.length > length) {
          await reader.cancel().catch(() => {});
          return { status: 400, reason: "a body past its length" };
        }
        chunks.push(next.value);
        at += next.value.length;
      }
    } catch {
      await reader?.cancel().catch(() => {});
      return { status: 400, reason: "the body broke off" };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    if (at !== length) return { status: 400, reason: "a body short of its length" };
    const out = new Uint8Array(length);
    let i = 0;
    for (const c of chunks) {
      out.set(c, i);
      i += c.length;
    }
    return out;
  });

/** How many Publisher's reports this instance reads at once: one more is refused. */
export const REPORT_READS = 2;

/** A length past every bound the mailbox keeps: what a declared length of more digits is read as. */
const PAST_ANY = 10 ** 15;

/**
 * The declared length of a request's body: none when it has none, or one that is not a number;
 * one of more than 15 digits as past every bound, never as a number it is not.
 */
const lengthOf = (request: Request): number | undefined => {
  const v = request.headers.get("content-length");
  if (v === null || !/^[0-9]+$/.test(v)) return undefined;
  return v.length > 15 ? PAST_ANY : Number(v);
};

/**
 * Why `request` is not one the mailbox takes as it is sent, if it is not: its own host over the
 * internal scheme, on no port, with no query or fragment; and one framing of its body,
 * its declared length, never `Transfer-Encoding`.
 */
const unlike = (request: Request, host: string): string | undefined => {
  const url = new URL(request.url);
  if (url.protocol !== "http:" || url.hostname !== host || url.port !== "") return "no such host";
  if (url.hash !== "" || request.url.includes("?")) return "no such route";
  if (request.headers.has("transfer-encoding")) return "one framing only: a declared length";
  return undefined;
};

/** A Publisher's request, on its own host. */
const publisher = <E, R>(
  box: Box<E, R>,
  p: Gate.Props,
  caller: Mailbox.Caller,
  request: Request,
  path: string,
  reading: { n: number },
): Effect.Effect<Response, E, R> =>
  Effect.gen(function* () {
    const refuse = (r: PM.Refusal) => text(r.status, `mergeloop mailbox: ${r.reason}`);
    const letGo = Effect.promise(() => request.body?.cancel().catch(() => {}) ?? Promise.resolve());
    const call = (c: JR.PublisherCall) => box.publisher(caller, p.phase, c);
    if (request.method === "GET" && path === "/jobs/self/spec") {
      const a = yield* call({ _tag: "spec" });
      return a._tag === "Spec"
        ? new Response(a.body, { status: 200, headers: { "content-type": "application/json" } })
        : a._tag === "Refused"
          ? refuse(a)
          : json({});
    }
    // A part, to a Publisher that is publishing: its index one decimal number, written one way
    // only, below the count of parts the mailbox stores.
    const index = path.startsWith(BUNDLE) ? path.slice(BUNDLE.length) : "";
    const part = /^(0|[1-9][0-9]*)$/.test(index) ? Number(index) : PARTS_MAX;
    if (request.method === "GET" && p.phase === "publishing" && part < PARTS_MAX) {
      const a = yield* call({ _tag: "part", index: part });
      if (a._tag === "Refused") return refuse(a);
      if (a._tag !== "Part") return text(500, "mergeloop mailbox: not a part");
      // Not asked once the request is given up; once asked, the read and the letting go of what
      // it hands back are one step no interruption splits, so a stream not handed on is always
      // cancelled. A read that never answers is waited on no longer than the gate fetch's stop
      // bound, whether the request was interrupted or the container hung up.
      if (request.signal.aborted) return text(502, "mergeloop mailbox: the request was given up");
      const stored = yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const read = yield* box.readStream(a.key);
          if (request.signal.aborted || read === undefined || read.length !== a.part.length) {
            void read?.stream.cancel().catch(() => {});
            return undefined;
          }
          return read;
        }),
      );
      if (stored === undefined) return text(502, "mergeloop mailbox: the part is not stored");
      return new Response(sized(stored.stream, stored.length), {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-length": String(stored.length),
        },
      });
    }
    if (request.method === "POST" && path === "/jobs/self/fetched") {
      yield* letGo;
      const a = yield* call({ _tag: "fetched" });
      return a._tag === "Refused" ? refuse(a) : json({});
    }
    if (request.method === "POST" && path === `${FILES}${RESULT_FILE}`) {
      // Who calls, and whether a report is the call expected now, before any body is read.
      const may = yield* box.publisherMay(caller, p.phase, "report");
      if (may !== undefined) {
        yield* letGo;
        return refuse(may);
      }
      if (reading.n >= REPORT_READS) {
        yield* letGo;
        return text(429, "mergeloop mailbox: reports in flight");
      }
      reading.n++;
      const body = yield* Effect.ensuring(
        bodyWithin(request, Publisher.REPORT_MAX),
        Effect.sync(() => {
          reading.n--;
        }),
      );
      if (!(body instanceof Uint8Array))
        return text(body.status, `mergeloop mailbox: ${body.reason}`);
      let report: string;
      try {
        report = new TextDecoder("utf-8", { fatal: true }).decode(body);
      } catch {
        return text(400, "mergeloop mailbox: the report is not UTF-8");
      }
      const decoded =
        p.phase === "preparing"
          ? Publisher.decodePrepareReport(report)
          : Publisher.decodePublishReport(report);
      if (decoded._tag === "Invalid") return text(400, `mergeloop mailbox: ${decoded.reason}`);
      const a = yield* call({ _tag: "report", report: decoded.value });
      return a._tag === "Refused" ? refuse(a) : json({});
    }
    if (request.method === "POST" && path === "/jobs/self/done") {
      yield* letGo;
      const a = yield* call({ _tag: "done" });
      return a._tag === "Refused" ? refuse(a) : json({});
    }
    return yield* notFound(request, "no such route");
  });

/** The container's request to the mailbox, served with the props bound to it. */
export const serve = <E = never, R = never>(box: Box<E, R>) => {
  /** Publisher's reports being read by this instance now. */
  const reading = { n: 0 };
  return (props: unknown, request: Request): Effect.Effect<Response, E, R> =>
    Effect.gen(function* () {
      const p = Gate.decodeProps(props);
      const caller = p === undefined ? undefined : callerOf(p.nonce);
      if (p === undefined || caller === undefined || !HOSTS.includes(p.host))
        return yield* notFound(request, "no such container");
      const why = unlike(request, p.host);
      if (why !== undefined) return yield* notFound(request, why);
      const path = new URL(request.url).pathname;
      // The bundle's parts are the artifacts host's; every other route is the mailbox's own host's.
      const own = path.startsWith(BUNDLE) ? Rows.INTERNAL.artifacts : Rows.INTERNAL.job;
      if (p.host !== own) return yield* notFound(request, "no such route");
      if (p.role === "publisher") return yield* publisher(box, p, caller, request, path, reading);
      // The JobBox's routes, to the JobBox's role alone.
      if (p.role !== "job") return yield* notFound(request, "no such route");
      if (request.method === "GET" && path === "/jobs/self/spec")
        return responseOf(yield* box.spec(caller));
      if (request.method === "POST" && path === "/jobs/self/done") {
        yield* Effect.promise(() => request.body?.cancel().catch(() => {}) ?? Promise.resolve());
        return responseOf(yield* box.done(caller));
      }
      if (request.method === "POST" && path.startsWith(FILES)) {
        const name = path.slice(FILES.length);
        const body = request.body ?? new ReadableStream<Uint8Array>({ start: (c) => c.close() });
        return responseOf(yield* box.uploadStream(caller, name, lengthOf(request), body));
      }
      return yield* notFound(request, "no such route");
    });
};
