// The model proxy, composed: a job's CLI calls it through the gate, which has already found the
// job's record by its props. In order:
// 1. who calls: the job running and before its deadline; the job's token, except on Claude Code's
//    hello, which carries none and is answered here;
// 2. the route and headers, before anything is read or asked for;
// 3. the body: a `Content-Length` up to `MAX_BODY` (an encoding is a header the shape refuses), read within `BODY_MS`
//    and the job's deadline, under the isolate's bound on bodies (`Bodies`); a refusal cancels it
//    unread, so the CLI is not left waiting on its upload;
// 4. the request checked whole (`request.ts`), and only then the workspace's credential read: none,
//    or one it cannot give, is the proxy's own 401; then decided for the job's grant;
// 5. its reservation (`meter.ts`) admitted by the record (`job.ts`); a call that waits for room
//    asks again, up to the cap's wait;
// 6. the job asked again at the last moment, then forwarded, with an abort at the deadline and
//    at the job's end (polled every `POLL_MS`);
// 7. the answer relayed (`relay.ts`), its settle or cut, and what it was, written to the record.
//
// One scope (`Held`) is the only holder of the proxy's ports and of the clock's waits: `handle` and
// `forward` reach the record, the credential, the bodies, the provider and the platform's keeping
// only through its methods, and `forward` is given no port, so a wait outside it cannot be written.
// It owns what a call takes: its room for the body, its place waiting for room, and its reservation
// once admitted, then sent; and it hears the CLI hang up, from the call's start until its answer's
// body is the relay's stream, whose cancel then hears it. Each method that asks a port checks for
// the CLI before asking and after: a CLI gone before is asked nothing, and one gone during ends the
// call after it; what lets go asks all the same, and a CLI gone while the provider answers is heard
// once the relay has the answer, so a provider's error is settled at nothing, not cut (`Held`).
// The sweeps (`sweeps/handlerInterleavings.test.ts`, `sweeps/handlerPaths.test.ts`, a fixed sample
// of them in `handlerSample.test.ts`) bring each trigger at every turn of every way a call goes,
// for each way the record's end writes go, and fail if any of the scope's methods is reached by
// none. Whichever way the call leaves, the scope lets go of what it still holds, once: the room,
// the place withdrawn, the reservation settled at nothing when nothing was sent, or cut once sent
// and not yet the relay's. Once the CLI has gone (once its answer is the relay's: once its cancel
// reaches the relay), nothing more is asked of the provider, nothing is recorded but what lets go,
// and the provider's call is aborted. A call is charged only if it was sent while the CLI was there
// and the job before its deadline.
//
// Every end write, the handler's and the relay's, is asked as one policy says (`asked`, `endAt` in
// `relay.ts`): up to twice; a settle at nothing is never followed by a cut. A sent call ends at the
// record once (`Held.sent`): the first settle or cut asked for, which every later caller waits
// for; a settle after a cut fails, and a cut after a settle at nothing asks nothing, so no path,
// the scope's letting go included, cuts a provider's error. An end write, or a record of what the
// call was, that the record does not take never throws out of `handle`: the CLI still gets its
// answer, and a call the record took no end for is cut by the record once its lease (`job.ts`)
// has passed. The deadline, the lease and the job's end abort the call; the relay then ends it, a
// provider's error settled at nothing, and once its answer is the CLI's the call is cut, whether
// or not it is being read, unless a settle at nothing was asked for it. A call is never sent at or
// after its lease.
//
// Memory: a request's body and its room in `Bodies` are one object (`Body`, `bodies.ts`), the
// scope's (`Held`) alone: the bytes are read into it, swapped there for the encoding that is sent
// (never longer, the room cut to fit), handed to the upstream call by it, and let go with their
// room together, once: when it is refused, capped, given up or answered, whichever comes first.
// No local, closure or field elsewhere holds them, so at every await a call retains of its body
// at most what `Bodies` counts for it. The body's text and parse tree are made and let go in the
// one synchronous step that decides it. `sweeps/handlerGates.test.ts` measures every await of
// every path.
//
// Every write to the record is awaited and handed to `waitUntil`, the platform's own keeping past
// the response (the Worker's `ctx.waitUntil`), the deadline's cut and its second ask with it: none
// rests on a timer or on the isolate living on.
//
// Every time it reads, waits on, polls at or gives up at is the `Clock`'s: the platform's
// (`REAL_CLOCK`), or a test's, which moves only when told, so no test waits on, or races, the
// machine's own time. Both read each length of wait by one contract (`timer`), which
// `clockContract.test.ts` checks on both at its boundaries.

import { type Bodies, Body } from "./bodies.ts";
import type { Api, Credential, Grant, Provider, Upstreams } from "./grant.ts";
import { type Access, type Admission, CAPS, type JobRecord, live, type ProxyEvent } from "./job.ts";
import { type Reservation, reserve } from "./meter.ts";
import { asked, type Call, type Ledger, type Outcome, relay } from "./relay.ts";
import {
  check,
  decide,
  decideWithoutGrant,
  ENCODES_LONGER,
  errorBody,
  type Incoming,
} from "./request.ts";
import type { Shapes } from "./shape.ts";

/** A request decided to go: only what is sent, and its reservation. */
interface Prepared {
  readonly _tag: "Prepared";
  readonly api: Api;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly reservation: Reservation;
}

/** The largest request body. */
export const MAX_BODY = 8 * 1024 * 1024;

/** How long a body may take to arrive once its turn has come, within the job's deadline. */
export const BODY_MS = 30_000;

/** How often a call in flight asks whether its job has ended. */
export const POLL_MS = 10_000;

/** How often a call waiting for room asks again: from the first, doubling to the last. */
export const WAIT_STEPS_MS = [100, 2_000] as const;

/** The time the proxy reads, and what it waits for: each length of wait as `timer` says. */
export interface Clock {
  readonly now: () => number;
  /** Resolves `ms` from now, or at once when `signal` aborts. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** A signal that aborts `ms` from now. */
  readonly after: (ms: number) => AbortSignal;
  /** Runs `tick` every `ms` until `signal` aborts. */
  readonly every: (ms: number, tick: () => void, signal: AbortSignal) => void;
}

/** The longest a timer waits: a platform's timer of more fires at once (Node, `workerd`). */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** What a wait of some length is, on every clock. */
export type Timer =
  | { readonly kind: "past" }
  | { readonly kind: "never" }
  | { readonly kind: "in"; readonly ms: number };

const PAST: Timer = { kind: "past" };
const NEVER: Timer = { kind: "never" };

/**
 * The one clock contract, which `REAL_CLOCK` and the tests' clock both read: a wait of `ms` that is
 * not in the future (`ms <= 0`, `-0`, `NaN`, `-Infinity`) is past, so `after` is aborted at once,
 * synchronously, `sleep` resolves at once and `every` never ticks; `Infinity` is never, so `after`
 * never aborts, `sleep` waits only for its signal and `every` never ticks; any other is a whole
 * number of milliseconds, a fraction rounded up, and at most `MAX_TIMER_MS`.
 */
export const timer = (ms: number): Timer =>
  !(ms > 0)
    ? PAST
    : ms === Number.POSITIVE_INFINITY
      ? NEVER
      : { kind: "in", ms: Math.min(MAX_TIMER_MS, Math.ceil(ms)) };

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = timer(ms);
    if (signal.aborted || t.kind === "past") return resolve();
    const id = t.kind === "in" ? setTimeout(done, t.ms) : undefined;
    function done() {
      clearTimeout(id);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** The platform's own time. */
export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  sleep,
  after: (ms) => {
    const t = timer(ms);
    return t.kind === "past"
      ? AbortSignal.abort()
      : t.kind === "never"
        ? new AbortController().signal
        : AbortSignal.timeout(t.ms);
  },
  every: (ms, tick, signal) => {
    const t = timer(ms);
    if (signal.aborted || t.kind !== "in") return;
    const id = setInterval(tick, t.ms);
    signal.addEventListener("abort", () => clearInterval(id), { once: true });
  },
};

/**
 * A signal that aborts `ms` from now by `clock`, or is aborted already when that is past
 * (`timer`): no clock is asked for a time already past.
 */
export const after = (clock: Pick<Clock, "after">, ms: number): AbortSignal =>
  timer(ms).kind === "past" ? AbortSignal.abort() : clock.after(ms);

/** Runs `then` when `signal` aborts, at once if it already has. */
const onAbort = (signal: AbortSignal, then: () => void) => {
  if (signal.aborted) then();
  else signal.addEventListener("abort", then, { once: true });
};

/**
 * `res`, its body failing as soon as `signal` aborts, whatever the platform's fetch does with the
 * signal: no read of the provider's answer outlives the call. An abort cancels the provider's own
 * stream too: a stream that has failed is never cancelled after, so the relay's cancel would not
 * reach it. Before an abort, the relay's cancel cancels it.
 */
const failingOn = (res: Response, signal: AbortSignal): Response => {
  if (res.body === null) return res;
  const source = res.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        onAbort(signal, () => {
          c.error(new Error("the call was aborted"));
          void source.cancel(signal.reason).catch(() => {});
        });
      },
      async pull(c) {
        const r = await source.read();
        if (r.done) c.close();
        else c.enqueue(r.value);
      },
      // The relay's cancel, before any abort, reaches the provider's stream.
      cancel(reason) {
        return source.cancel(reason).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
};

export interface ModelProxy {
  /** The job's key: what its bodies are counted under in the isolate. */
  readonly job: string;
  readonly record: JobRecord;
  /** The workspace's credential for the provider now, or none left. */
  readonly credential: (provider: Provider) => Promise<Credential | null>;
  readonly shapes: Shapes;
  readonly upstreams: Upstreams;
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly bodies: Bodies;
  /** Keeps a write going past the response: the Worker's `ctx.waitUntil`. */
  readonly waitUntil: (p: Promise<unknown>) => void;
  readonly pollMs?: number;
  readonly waitStepsMs?: readonly [number, number];
  /** How long a call waits for room in flight: the job's `Caps.waitMs`. */
  readonly waitMs?: number;
  readonly bodyMs?: number;
  readonly clock?: Clock;
}

/** Equal strings, compared in time that depends only on their lengths. */
const same = (a: string, b: string): boolean => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
};

/** The proxy's own answer, in `api`'s shape: never retried, since none mends by retrying. */
const answer = (api: Api, status: number, type: string, message: string) =>
  new Response(errorBody(api, type, message), {
    status,
    headers: { "content-type": "application/json", "x-should-retry": "false" },
  });

/**
 * What the proxy answers when the job is over, or the token is not its, and when a cap is
 * reached: a 400, the one status on which both pinned CLIs end at once and keep the reason, and
 * on which the job program's drivers read the run as failed, not as the provider unavailable
 * (`record/answers.json`, from running them against the proxy: Codex retries a 401 five times
 * and drops a 429's reason; both drivers read a 401 or 429 as the provider's refusal).
 */
const OVER = { status: 400, type: "invalid_request_error" } as const;
/** What the proxy answers when the workspace has no credential it can use for the job's model. */
const NO_CREDENTIAL = { status: 401, type: "authentication_error" } as const;
const CAPPED = { status: 400, type: "invalid_request_error" } as const;

/** Which of the job's caps a call to `path` is admitted under. */
const routeOf = (path: string): Route =>
  path.split("?")[0]?.endsWith("/count_tokens") ? "count" : "generation";

/** A job's call to the model proxy, answered. */
export const handle = async (proxy: ModelProxy, request: Request): Promise<Response> => {
  const url = new URL(request.url);
  const path = url.pathname + url.search;
  const api: Api = path.startsWith("/openai/") ? "responses" : "messages";
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    headers[k] = v;
  });
  const clock = proxy.clock ?? REAL_CLOCK;
  // Every port is reached through the scope from here: none is named again below.
  const held = new Held(proxy, clock, request);
  const over = () =>
    answer(api, OVER.status, OVER.type, "the job has ended, or this is not its token");
  const gone = () =>
    answer(api, 400, "invalid_request_error", "the request was given up before it was sent");

  try {
    const access = await held.access();
    if (!live(access, clock.now())) return await held.leave(over());
    const blank: Incoming = { method: request.method, path, headers, body: undefined };
    const front = decideWithoutGrant(blank, proxy.shapes);
    if (front?._tag === "Local") return new Response(null, { status: front.status });
    const token = headers["x-api-key"] ?? headers.authorization?.replace(/^Bearer /, "") ?? "";
    if (!same(token, access.token)) return await held.leave(over());
    if (front?._tag === "Refused") return await held.refused(front);
    // A job whose caps are spent, as its record said just now, is refused before anything is read
    // of the call or for it: its body, its credential.
    const spent = access.spent?.[routeOf(path)];
    if (spent !== undefined) {
      // As the admission tells it: the cap the job reached, in its events. Calls refused for want
      // of a credential are refusals already recorded, each.
      if (spent !== "credential") await held.event({ kind: "proxy-cap", cap: spent });
      return await held.leave(
        answer(
          api,
          CAPPED.status,
          CAPPED.type,
          spent === "credential"
            ? "proxy-cap: credential: the workspace's credential could not be used too many times"
            : `proxy-cap: ${spent}: the job reached its cap`,
        ),
      );
    }

    const stated = headers["content-length"];
    if (stated === undefined)
      return await held.leave(answer(api, 411, "invalid_request_error", "a body without a length"));
    if (!/^\d{1,9}$/.test(stated))
      return await held.leave(
        answer(api, 400, "invalid_request_error", "a length that is no number"),
      );
    const length = Number(stated);
    if (length > MAX_BODY)
      return await held.leave(
        answer(api, 413, "request_too_large", `a body over ${MAX_BODY} bytes`),
      );

    return await forward(held, access, length, {
      api,
      path,
      blank,
      over,
      time: clock,
      shapes: proxy.shapes,
      upstreams: proxy.upstreams,
      waitStepsMs: proxy.waitStepsMs ?? WAIT_STEPS_MS,
      waitMs: proxy.waitMs ?? CAPS.waitMs,
      bodyMs: proxy.bodyMs ?? BODY_MS,
    });
  } catch (e) {
    if (e instanceof Gone) return await held.leave(gone());
    throw e;
  } finally {
    await held.release();
  }
};

/** The CLI hung up: the call leaves, holding nothing. */
class Gone extends Error {}

/**
 * The one scope of a call: the only holder of the proxy's ports (the record, the credential, the
 * bodies, the provider, the platform's keeping) and of the clock's waits, and of what the call
 * takes (its room for the body, its place waiting for room, its reservation once admitted, then
 * sent). It hears the CLI hang up from the call's start until its answer is the relay's stream,
 * whose cancel then hears it.
 *
 * Each method that asks something of a port checks for the CLI before asking (none is asked of a
 * CLI gone) and after (a CLI gone meanwhile ends the call, `Gone`), except what lets go
 * (`withdraw`, `cut`, `release`), which asks for a CLI gone too, the poll, which only stops asking,
 * and the provider's answer: a CLI gone while it is sent is heard after it, by `answered` once an
 * unreached call is cut, or by `handOff` once the relay has the answer, so the relay settles a
 * provider's error at nothing; once a settle at nothing is asked, no cut follows it (`sent`). Every
 * end write is asked as the relay's end policy says (`asked`), and one the record does not take
 * never throws: the call is left to its lease. What the call was (`answered`), if the record does
 * not take it, is let be.
 */
export class Held {
  /** The request's body and its room: the only holder of the bytes (`Body`). */
  private body: Body | undefined;
  private ticket: number | undefined;
  private admitted: number | undefined;
  /** The sent call's settle or cut. */
  private ledger: Ledger | undefined;
  private handedOff = false;
  /** Stops the call's poll of the job: once the call is the relay's, its end does. */
  private stopping: (() => void) | undefined;
  private readonly proxy: ModelProxy;
  private readonly clock: Clock;
  /** The CLI's request: its body is the upload. */
  private readonly request: Pick<Request, "signal" | "body">;
  /** The CLI's request: its abort is the CLI hanging up. */
  private readonly signal: AbortSignal;
  /** Run when the CLI hangs up, until the answer's body is the relay's stream. */
  private readonly hangUps = new Set<() => void>();
  private readonly heard = () => {
    for (const f of this.hangUps) f();
  };
  constructor(proxy: ModelProxy, clock: Clock, request: Pick<Request, "signal" | "body">) {
    this.proxy = proxy;
    this.clock = clock;
    this.request = request;
    this.signal = request.signal;
    this.signal.addEventListener("abort", this.heard, { once: true });
  }
  /** A write the properties rest on: awaited, and kept past the response (`waitUntil`). */
  private durable<T>(p: Promise<T>): Promise<T> {
    this.proxy.waitUntil(p);
    return p;
  }
  /** The CLI is still there: else the call leaves (`Gone`), before anything more is asked. */
  private here() {
    if (this.signal.aborted) throw new Gone();
  }
  /** `ask` asked if the CLI is there; then, if it has gone meanwhile, the call leaves (`Gone`). */
  private async step<T>(ask: () => Promise<T>): Promise<T> {
    this.here();
    const v = await ask();
    this.here();
    return v;
  }
  /** A write of what the CLI caused, kept: none once it has gone, and the call leaves after it. */
  private async write<T>(write: () => Promise<T>): Promise<T> {
    return this.step(() => this.durable(write()));
  }
  /** The job as the record has it now. */
  access(): Promise<Access | undefined> {
    return this.step(() => this.proxy.record.access());
  }
  /** The workspace's credential for `provider` now, or none. */
  credential(provider: Provider): Promise<Credential | null> {
    return this.step(() => this.proxy.credential(provider));
  }
  /**
   * What the call was, recorded: by the sent call's ledger once there is one. One the record does
   * not take is let be: the CLI still gets its answer.
   */
  async answered(outcome: Outcome): Promise<void> {
    const ledger = this.ledger;
    await this.write(() =>
      (ledger === undefined ? this.proxy.record.answered(outcome) : ledger.answered(outcome)).catch(
        () => {},
      ),
    );
  }
  /** A call refused for want of a usable credential, recorded: a refusal, and counted as one. */
  async noCredential(): Promise<void> {
    await this.write(() => this.proxy.record.answered("no-credential").catch(() => {}));
  }
  /** One of the job's events, recorded. */
  async event(event: ProxyEvent): Promise<void> {
    await this.write(() => this.proxy.record.event(event));
  }
  /** `res`, the CLI's upload let go unread, so it is not left waiting on it. */
  async leave(res: Response): Promise<Response> {
    await this.request.body?.cancel().catch(() => {});
    return res;
  }
  /** A refusal answered, and recorded as the job's event if it is one. */
  async refused(d: Refused): Promise<Response> {
    const refusal = d.refusal;
    if (refusal !== undefined) await this.event(refusal);
    return await this.leave(
      new Response(d.body, { status: d.status, headers: { "content-type": "application/json" } }),
    );
  }
  /** Room for the body's `length`, once its turn has come before `deadline`: whether it came. */
  async room(length: number, deadline: AbortSignal): Promise<boolean> {
    this.here();
    const hold = await this.proxy.bodies
      .acquire(this.proxy.job, length, AbortSignal.any([this.signal, deadline]))
      .catch(() => undefined);
    if (hold !== undefined) this.body = new Body(hold, length);
    this.here();
    return hold !== undefined;
  }
  /** The CLI's body read into its room: whether it was whole, of its length, before `within`. */
  read(within: AbortSignal): Promise<boolean> {
    const body = this.body;
    if (body === undefined) return Promise.resolve(false);
    return this.step(() => body.fill(this.request.body, AbortSignal.any([this.signal, within])));
  }
  /** The body decided in one synchronous step (`Body.swap`): what is sent kept, or none. */
  decided<T>(f: (bytes: Uint8Array) => readonly [Uint8Array | undefined, T]): T {
    const body = this.body;
    if (body === undefined) throw new Error("no body to decide");
    return body.swap(f);
  }
  /** The body and its room let go: nothing of it will be sent. */
  drop() {
    this.body?.letGo();
  }
  /** The record's admission, asked again with the place held: the call admitted, or its place. */
  async admit(route: Route, reservation: Reservation): Promise<Admission> {
    this.here();
    const { unit, amount } = reservation;
    const a = await this.durable(
      this.proxy.record.admit(route, unit, amount, this.clock.now(), this.ticket),
    );
    this.ticket = a._tag === "Wait" ? a.ticket : undefined;
    if (a._tag === "Admitted") this.admitted = a.id;
    this.here();
    return a;
  }
  /** The wait before asking for room again: over at once if the CLI hangs up. */
  pause(ms: number): Promise<void> {
    return this.step(() => this.clock.sleep(ms, this.signal));
  }
  /** The place waiting given up: asked for a CLI gone too, as what lets go; then left (`Gone`). */
  async withdraw() {
    const ticket = this.ticket;
    if (ticket !== undefined) await this.durable(this.proxy.record.withdraw(ticket));
    this.ticket = undefined;
    this.here();
  }
  /** Whether the CLI has gone while this scope hears it. */
  private gone(): boolean {
    return this.signal.aborted && !this.handedOff;
  }
  /**
   * The job asked whether it has ended every `pollMs` until `stopped`, `end` run when it has; not
   * asked for a CLI gone while this scope hears it. An answer that comes after the CLI went is acted
   * on all the same: `end` then asks nothing, and what it marks is told no record for a CLI gone.
   * Stopped on the way out, unless the relay has the call.
   */
  poll(end: () => void, stopped: AbortController) {
    this.stopping = () => stopped.abort();
    this.clock.every(
      this.proxy.pollMs ?? POLL_MS,
      () => {
        if (this.gone()) return;
        this.proxy.record.ended().then(
          (ended) => ended && end(),
          () => {},
        );
      },
      stopped.signal,
    );
  }
  /** `f` run if the CLI hangs up while this scope hears it, at once if it already has. */
  onHangUp(f: () => void) {
    if (this.signal.aborted) f();
    else this.hangUps.add(f);
  }
  /**
   * The call sent to the provider with the body, the CLI there: its answer, or none when it could
   * not be reached. The body is the upstream call's while it is sent, and it and its room are let
   * go once the call has answered or failed (`Body.send`), before the answer is read.
   */
  async send(url: string, init: Omit<RequestInit, "body">): Promise<Response | undefined> {
    this.here();
    const body = this.body;
    if (body === undefined) return undefined;
    return await body
      .send((bytes) => this.proxy.fetch(url, { ...init, body: bytes }))
      .catch(() => undefined);
  }
  /**
   * The reservation, sent: settled or cut once, the first asked for, which every later caller waits
   * for (a write that fails leaves the end to be asked for again), and no cut after a settle at
   * nothing. What the call was is recorded for a `generation` call, unless the CLI went before its
   * answer was the relay's stream: from then, the relay hears the CLI go as its stream's cancel,
   * which tells no refusal. Each write ends `stop`.
   */
  sent(route: Route, stop: () => void): Ledger {
    const id = this.admitted as number;
    this.admitted = undefined;
    // The call's one end. Its kind is the first asked for, except that a cut, once asked, is the
    // end even if it failed: a settle after a cut never takes effect, so nothing held for the
    // usage is released after a cut began. A settle at nothing, once asked, is never followed by
    // a cut (`endAt`'s rule): a cut asked after it asks nothing, and the call is the lease's if
    // the record took neither. Every write in flight is waited for by every later caller; one that
    // fails may be asked again, of its own kind, or yield to a cut.
    let kind: "settle" | "cut" | undefined;
    let done: Promise<void> | undefined;
    let committed = false;
    let atNothing = false;
    const once = async (asked: "settle" | "cut", write: () => Promise<void>, nothing = false) => {
      while (done !== undefined)
        try {
          await done;
        } catch (e) {
          if (kind === asked) throw e;
        }
      if (asked === "settle" && kind === "cut") throw new Error("the call was cut");
      if (committed || (asked === "cut" && atNothing)) return;
      kind = asked;
      if (nothing) atNothing = true;
      stop();
      const mine = this.durable(write());
      done = mine;
      try {
        await mine;
        committed = true;
      } finally {
        if (done === mine) done = undefined;
      }
    };
    const record = this.proxy.record;
    const ledger: Ledger = {
      settle: (amount, usage) =>
        once("settle", () => record.settle(id, amount, usage), amount === 0),
      cut: () => once("cut", () => record.cut(id)),
      answered: async (outcome) => {
        if (route !== "generation") return;
        if (this.gone()) return;
        await this.durable(record.answered(outcome));
      },
    };
    this.ledger = ledger;
    return ledger;
  }
  /** The call's end at the record, cut, while it is still this scope's (`asked`). */
  async cut() {
    const ledger = this.ledger;
    if (ledger !== undefined) await asked(() => ledger.cut());
  }
  /**
   * The deadline or the job's end has come: once the answer is the CLI's, the call is cut, whether
   * or not it is being read, kept past the response. Before, the abort ends the relay's read, and
   * the relay ends the call: a provider's error is settled at nothing, never charged.
   */
  ended() {
    if (this.handedOff) void this.durable(this.cutLater());
  }
  /**
   * The provider's answer relayed (`relay`), the CLI's from here: its body's cancel hears the CLI,
   * and ends the call. The relay ends the call even for a CLI gone as it came (it asks the provider
   * nothing more), and that answer is let go here.
   */
  async handOff(call: Call, upstream: Response): Promise<Response> {
    const res = await relay(call, upstream);
    if (this.signal.aborted) {
      await res.body?.cancel().catch(() => {});
      throw new Gone();
    }
    this.handedOff = true;
    this.deaf();
    return res;
  }
  /** The relay's call cut (`asked`): no one waits for it here. */
  private async cutLater() {
    const ledger = this.ledger;
    if (ledger !== undefined) await asked(() => ledger.cut());
  }
  private deaf() {
    this.signal.removeEventListener("abort", this.heard);
    this.hangUps.clear();
  }
  /** Everything still held, let go: each part whatever another part does. */
  async release() {
    this.deaf();
    const { body, ticket, admitted } = this;
    // Once handed off, the call is the relay's to end, and the deadline's to cut (`ended`).
    const ledger = this.handedOff ? undefined : this.ledger;
    this.body = undefined;
    this.ticket = undefined;
    this.admitted = undefined;
    try {
      body?.letGo();
    } finally {
      // Asked once here, whether or not the call's own ask failed: a waiter that stops asking is
      // forgotten by the record in time all the same (`STALE_MS`).
      if (ticket !== undefined)
        await this.durable(this.proxy.record.withdraw(ticket)).catch(() => {});
      // Admitted and never sent: nothing was spent, settled at nothing, never cut. Sent, and not
      // the relay's: cut, unless it has ended or was settled at nothing (`sent`). Each asked as the end policy says (`asked`); what the
      // record does not take it cuts at the call's lease.
      if (admitted !== undefined)
        await asked(() => this.durable(this.proxy.record.settle(admitted, 0)));
      if (ledger !== undefined) await asked(() => ledger.cut());
      if (!this.handedOff) this.stopping?.();
    }
  }
}

type Route = "generation" | "count";

type Refused = {
  status: number;
  body: string;
  refusal: Parameters<JobRecord["event"]>[0] | undefined;
};

/**
 * What `forward` reads besides `Held`: the request, the proxy's settings and the clock's pure
 * reads. No port is here, so every wait `forward` makes is one of `Held`'s.
 */
interface Forwarding {
  readonly api: Api;
  readonly path: string;
  readonly blank: Incoming;
  readonly over: () => Response;
  readonly time: Pick<Clock, "now" | "after">;
  readonly shapes: Shapes;
  readonly upstreams: Upstreams;
  readonly waitStepsMs: readonly [number, number];
  readonly waitMs: number;
  readonly bodyMs: number;
}

/**
 * The body: its turn waited for until `deadline`, then read in time into its room (`Body`), and
 * decided in one synchronous step there. What is sent takes the place of the bytes read, its room
 * cut to its length; a body refused is let go with its room before the refusal is recorded. Only
 * the `Body` holds either: what this returns is what the call needs besides.
 */
const prepare = async (
  held: Held,
  length: number,
  deadline: AbortSignal,
  access: Access,
  a: Forwarding,
): Promise<readonly [Prepared, Grant] | Response> => {
  const { api, time } = a;
  if (!(await held.room(length, deadline))) return await held.leave(a.over());
  const reading = AbortSignal.any([deadline, after(time, a.bodyMs)]);
  if (!(await held.read(reading))) {
    held.drop();
    return await held.leave(
      deadline.aborted
        ? a.over()
        : reading.aborted
          ? answer(api, 408, "timeout_error", "the body did not arrive in time")
          : answer(api, 400, "invalid_request_error", "a body not of its stated length"),
    );
  }
  // Checked whole before the credential is read: a body no CLI sends asks nothing of the vault.
  const checked = held.decided((raw) => [
    raw,
    check({ ...a.blank, body: raw }, access.provider, access.model, a.shapes),
  ]);
  if (checked !== undefined) {
    held.drop();
    // Answered here: none but the hello, which `handle` answered before its body.
    return checked._tag === "Refused"
      ? await held.refused(checked)
      : await held.leave(new Response(null, { status: checked.status }));
  }
  // One the port cannot give is the proxy's own answer. A CLI gone meanwhile is heard at the next
  // step, as anywhere.
  const credential = await held.credential(access.provider).catch((): "unusable" => "unusable");
  if (credential === null || credential === "unusable") {
    held.drop();
    await held.noCredential();
    return await held.leave(
      answer(
        api,
        NO_CREDENTIAL.status,
        NO_CREDENTIAL.type,
        credential === null
          ? "the workspace has no credential for the job's model"
          : "the workspace's credential for the job's model cannot be used: sign in again, or set a key, in the dashboard settings",
      ),
    );
  }
  const grant: Grant = { provider: access.provider, model: access.model, credential };
  const decided = held.decided<Prepared | Refused | "longer">((raw) => {
    const d = decide({ ...a.blank, body: raw }, grant, a.shapes, a.upstreams);
    if (d._tag !== "Forward") return [undefined, d as Refused];
    // What is sent is the encoding of what was checked: the pinned CLIs' own bytes, or fewer
    // where their offered search was taken out. One longer than what was read is no CLI's.
    if (d.body.length > length) return [undefined, "longer"];
    const prepared: Prepared = {
      _tag: "Prepared",
      api: d.api,
      url: d.url,
      headers: d.headers,
      reservation: reserve(d.api, grant, d.value, d.body.length),
    };
    return [d.body, prepared];
  });
  // Refused: the one route answered here, the hello, was answered by `handle` before its body.
  if (decided === "longer") return answer(api, 400, "invalid_request_error", ENCODES_LONGER);
  if (!("reservation" in decided)) return await held.refused(decided);
  return [decided, grant];
};

/** The call from its body to the provider's answer, everything it takes owned by `held`. */
const forward = async (
  held: Held,
  access: Access,
  length: number,
  a: Forwarding,
): Promise<Response> => {
  const { api, time } = a;
  // The job's deadline, as the latest read of its access says it: the first read's for the body and
  // the wait for room; once admitted, the earlier of the last read's and the call's lease.
  let deadline = after(time, access.deadline - time.now());
  // The body, read and decided (`prepare`): from here its encoding is kept by its `Body` alone.
  const ready = await prepare(held, length, deadline, access, a);
  if (ready instanceof Response) return ready;
  const [{ api: sent, url: to, headers: upstreamHeaders, reservation }, grant] = ready;

  const route: Route = routeOf(a.path);
  const [first, last] = a.waitStepsMs;
  // Waiting for room, in turn: never past the deadline; a CLI that hangs up leaves its place.
  let admitted: Admission;
  for (let step = first, waited = 0; ; step = Math.min(2 * step, last)) {
    admitted = await held.admit(route, reservation);
    if (admitted._tag !== "Wait") break;
    const left = access.deadline - time.now();
    if (waited >= a.waitMs || left <= 0) break;
    await held.pause(Math.min(step, left));
    waited += step;
  }
  if (admitted._tag !== "Admitted") {
    held.drop();
    if (admitted._tag === "Ended" || time.now() >= access.deadline)
      return await held.leave(a.over());
    if (admitted._tag === "Wait") {
      await held.withdraw();
      if (time.now() >= access.deadline) return await held.leave(a.over());
    }
    const cap = admitted.cap;
    await held.event({ kind: "proxy-cap", cap });
    return answer(
      api,
      CAPPED.status,
      CAPPED.type,
      cap === "unit"
        ? "proxy-cap: unit: the job's calls are metered in another unit than this one's"
        : `proxy-cap: ${cap}: the job reached its cap`,
    );
  }

  // The job asked again at the last moment: nothing is sent for a job that has ended, or at or
  // after the call's lease; the deadline is the earlier of the one this read gives and the lease.
  const now = await held.access();
  const at = time.now();
  if (!live(now, at) || at >= admitted.until) return await held.leave(a.over());
  deadline = after(time, Math.min(now.deadline, admitted.until) - at);

  const controller = new AbortController();
  const abort = () => controller.abort();
  let jobEnded = false;
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  // The deadline or the job's end: the call is aborted, which ends any read of its answer, and the
  // relay ends the call; once its answer is the CLI's, it is cut (`Held.ended`). Once the call's
  // end write has begun (`stop`), neither is heard: the call is not the job's to have ended, so a
  // provider's failure stays a refusal.
  const end = () => {
    if (stopped.signal.aborted) return;
    jobEnded = true;
    stop();
    abort();
    held.ended();
  };
  // Neither is past yet: both were read just now, before the lease and the deadline.
  onAbort(deadline, end);
  held.onHangUp(abort);
  held.poll(end, stopped);
  // Sent only now, the CLI there: from here the reservation is the call's to settle or cut.
  const upstream = await held.send(to, {
    method: "POST",
    headers: upstreamHeaders,
    signal: controller.signal,
    redirect: "manual",
  });
  const ledger = held.sent(route, stop);
  if (upstream === undefined) {
    // Cut, or left to its lease if the record takes no cut: either way, the answer is recorded.
    await held.cut();
    // Not reached, before any output: the provider's failure, unless the job ended it.
    await held.answered(jobEnded ? "other" : "refusal");
    return answer(api, 502, "api_error", "the model API could not be reached");
  }
  const call: Call = {
    api: sent,
    grant,
    token: access.token,
    ledger,
    abort,
    endedByJob: () => jobEnded,
    writes: reservation.writes,
  };
  // A 2xx answer is relayed as it streams; any other is read whole first, and a CLI that goes
  // meanwhile ends the call, settled at nothing, as the provider did not run it.
  return await held.handOff(call, failingOn(upstream, controller.signal));
};
