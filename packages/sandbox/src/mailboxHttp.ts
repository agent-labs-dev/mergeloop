// The mailbox over HTTP: what a container's request to `job.mergeloop.internal` becomes, once the
// gate has sent it on. The one place a container speaks to the runner directly, so it takes nothing
// from the container but the request itself:
// - who calls is the props the platform bound to the container's intercept: its role, and its
//   attempt and run (the nonce, `<attempt>/<run>`), never anything the request says;
// - a request is served only on a route the gate's own rows open to those props on this host, by
//   the same match (`Gate.matches`): anything else is a 404, its body cancelled unread;
// - each route is one of the mailbox's calls, and what it answers is the mailbox's: its refusals
//   keep their status and reason;
// - an upload streams its body into the runner's object, with the length the request declares,
//   which the mailbox bounds; a body is never read here.
//
// The JobBox's routes are served: its spec, its output files, done. A Publisher's are not yet: they
// are refused as not found, as is any route of one role from the other.
import { Gate, Rows } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import type * as Mailbox from "./mailbox.ts";

/** The runner's mailbox calls, as its object serves them. */
export interface Box {
  readonly spec: (caller: Mailbox.Caller) => Effect.Effect<Mailbox.Answer>;
  readonly uploadStream: (
    caller: Mailbox.Caller,
    name: string,
    length: number | undefined,
    stream: ReadableStream<Uint8Array>,
  ) => Effect.Effect<Mailbox.Answer>;
  readonly done: (caller: Mailbox.Caller) => Effect.Effect<Mailbox.Answer>;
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

const FILES = "/jobs/self/files/";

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

/** The container's request to the mailbox, served with the props bound to it. */
export const serve =
  (box: Box) =>
  (props: unknown, request: Request): Effect.Effect<Response> =>
    Effect.gen(function* () {
      const p = Gate.decodeProps(props);
      const caller = p === undefined ? undefined : callerOf(p.nonce);
      if (p === undefined || caller === undefined || p.host !== Rows.INTERNAL.job)
        return yield* notFound(request, "no such container");
      const why = unlike(request, p.host);
      if (why !== undefined) return yield* notFound(request, why);
      const url = new URL(request.url);
      const rows = Gate.rowsFor(p).filter((r) => r.hosts.includes(Rows.INTERNAL.job));
      const open = rows.some((r) =>
        Gate.matches(r, p, request.method, url.pathname, url.search.replace(/^\?/, "")),
      );
      if (!open) return yield* notFound(request, "no such route");
      if (p.role !== "job") return yield* notFound(request, "a Publisher's mailbox is not served");
      const path = url.pathname;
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
