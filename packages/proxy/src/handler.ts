// The model proxy, composed: a job's CLI calls it through the gate, which has already found the
// job's record by its props. In order:
// 1. who calls: the job running and before its deadline; the job's token, except on Claude Code's
//    hello, which carries none and is answered here;
// 2. the route and headers, before anything is read or asked for;
// 3. the body: a `Content-Length` up to `MAX_BODY` (an encoding is a header the shape refuses), read within `BODY_MS`
//    and the job's deadline, under the isolate's bound on bodies (`Bodies`); a refusal cancels it
//    unread, so the CLI is not left waiting on its upload;
// 4. the request decided (`request.ts`) for the job's grant and the workspace's credential;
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
// Memory: at every await of a call, what it retains of its request is at most what `Bodies`
// counts for it (`bodies.ts`, against the job's bound and the isolate's). Its copies:
// - each chunk of the upload, copied into the bytes read and let go at once;
// - the bytes read, counted at the stated length, alive only in `prepare`;
// - their text, parse tree and decision, made and let go in one synchronous step there, so at most
//   one runs in an isolate at a time;
// - the encoding that is sent, never longer: counted, its room cut to its length, until the
//   upstream call has taken it; then let go with its room, before the answer is relayed.
// `sweeps/handlerMemory.test.ts` measures each place a call waits.
//
// Every write to the record is awaited and handed to `waitUntil`, the platform's own keeping past
// the response (the Worker's `ctx.waitUntil`), the deadline's cut and its second ask with it: none
// rests on a timer or on the isolate living on.
//
// Every time it reads, waits on, polls at or gives up at is the `Clock`'s: the platform's
// (`REAL_CLOCK`), or a test's, which moves only when told, so no test waits on, or races, the
// machine's own time. Both read each length of wait by one contract (`timer`), which
// `clockContract.test.ts` checks on both at its boundaries.

import type { Bodies, Hold } from "./bodies.ts";
import type { Api, Credential, Grant, Provider, Upstreams } from "./grant.ts";
import { type Access, type Admission, CAPS, type JobRecord, live, type ProxyEvent } from "./job.ts";
import { type Reservation, reserve } from "./meter.ts";
import { asked, type Call, type Ledger, type Outcome, relay } from "./relay.ts";
import { decide, decideWithoutGrant, errorBody, type Incoming } from "./request.ts";
import type { Shapes } from "./shape.ts";

/** A request decided to go: only what is sent, and its reservation. */
interface Prepared {
  readonly _tag: "Prepared";
  readonly api: Api;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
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
 * signal: no read of the provider's answer outlives the call. An abort leaves the provider's own
 * stream to the platform; the relay's cancel cancels it.
 */
const failingOn = (res: Response, signal: AbortSignal): Response => {
  if (res.body === null) return res;
  const source = res.body.getReader();
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        onAbort(signal, () => c.error(new Error("the call was aborted")));
      },
      async pull(c) {
        const r = await source.read();
        if (r.done) c.close();
        else c.enqueue(r.value);
      },
      // The relay's cancel reaches the provider's stream; the abort is left to the platform.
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
const CAPPED = { status: 400, type: "invalid_request_error" } as const;

/** `body`, read whole when it is exactly `length` bytes before `signal` aborts, else none. */
const readExactly = async (
  body: ReadableStream<Uint8Array> | null,
  length: number,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> => {
  const out = new Uint8Array(length);
  if (body === null) return length === 0 ? out : undefined;
  const reader = body.getReader();
  const gone = () => void reader.cancel().catch(() => {});
  if (signal.aborted) {
    gone();
    return undefined;
  }
  signal.addEventListener("abort", gone, { once: true });
  let at = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) return undefined;
      if (done) return at === length ? out : undefined;
      if (at + value.length > length) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      out.set(value, at);
      at += value.length;
    }
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener("abort", gone);
  }
};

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

    const credential = await held.credential(access.provider);
    if (credential === null) {
      await held.answered("refusal");
      return await held.leave(
        answer(
          api,
          401,
          "authentication_error",
          "the workspace has no credential for the job's model",
        ),
      );
    }
    return await forward(held, access, credential, length, {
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
  private hold: Hold | undefined;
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
  /** Room for the body's `length`, once its turn has come before `deadline` (else none): held here. */
  async room(length: number, deadline: AbortSignal): Promise<Hold | undefined> {
    this.here();
    this.hold = await this.proxy.bodies
      .acquire(this.proxy.job, length, AbortSignal.any([this.signal, deadline]))
      .catch(() => undefined);
    this.here();
    return this.hold;
  }
  /** Gives back part of the body's room, or all of it. */
  let(bytes?: number) {
    this.hold?.release(bytes);
  }
  /** The CLI's body, read whole when it is exactly `length` bytes before `within` aborts. */
  read(length: number, within: AbortSignal): Promise<Uint8Array | undefined> {
    return this.step(() =>
      readExactly(this.request.body, length, AbortSignal.any([this.signal, within])),
    );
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
   * The call sent to the provider, the CLI there: its answer, or none when it could not be reached.
   * The upstream call has taken the body: its room is let go before the answer is read.
   */
  async send(url: string, init: RequestInit): Promise<Response | undefined> {
    this.here();
    const res = await this.proxy.fetch(url, init).catch(() => undefined);
    this.let();
    return res;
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
      settle: (amount) => once("settle", () => record.settle(id, amount), amount === 0),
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
    const { hold, ticket, admitted } = this;
    // Once handed off, the call is the relay's to end, and the deadline's to cut (`ended`).
    const ledger = this.handedOff ? undefined : this.ledger;
    this.hold = undefined;
    this.ticket = undefined;
    this.admitted = undefined;
    try {
      hold?.release();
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
 * The body: its turn waited for until `deadline`, then read in time, held as counted for the job
 * and the isolate, and decided in one synchronous step. The bytes read, their text and their parse
 * live only in this function, which awaits nothing after the read: what it returns is the encoding
 * that is sent, with its room cut to its length, or the answer when it is not sent.
 */
const prepare = async (
  held: Held,
  length: number,
  deadline: AbortSignal,
  grant: Grant,
  a: Forwarding,
): Promise<Prepared | Response> => {
  const { api, time } = a;
  const hold = await held.room(length, deadline);
  if (hold === undefined) return await held.leave(a.over());
  const reading = AbortSignal.any([deadline, after(time, a.bodyMs)]);
  const raw = await held.read(length, reading);
  if (raw === undefined) {
    held.let();
    return await held.leave(
      deadline.aborted
        ? a.over()
        : reading.aborted
          ? answer(api, 408, "timeout_error", "the body did not arrive in time")
          : answer(api, 400, "invalid_request_error", "a body not of its stated length"),
    );
  }
  const d = decide({ ...a.blank, body: raw }, grant, a.shapes, a.upstreams);
  if (d._tag !== "Forward") {
    // Refused: the one route answered here, the hello, was answered by `handle` before its body.
    // Its room is kept while the refusal is recorded, as the bytes read are still alive.
    const refused = await held.refused(d as Refused);
    held.let();
    return refused;
  }
  // What is sent is the encoding of what was checked: the pinned CLIs' own bytes, or fewer where
  // their offered search was taken out. One longer than what was read is no CLI's, and is not sent.
  if (d.body.length > length) {
    held.let();
    return answer(api, 400, "invalid_request_error", "a body that encodes longer than it was sent");
  }
  held.let(length - d.body.length);
  return {
    _tag: "Prepared",
    api: d.api,
    url: d.url,
    headers: d.headers,
    body: d.body,
    reservation: reserve(d.api, grant, d.value, d.body.length),
  };
};

/** The call from its body to the provider's answer, everything it takes owned by `held`. */
const forward = async (
  held: Held,
  access: Access,
  credential: Credential,
  length: number,
  a: Forwarding,
): Promise<Response> => {
  const { api, time } = a;
  const grant = { provider: access.provider, model: access.model, credential };
  // The job's deadline, as the latest read of its access says it: the first read's for the body and
  // the wait for room; once admitted, the earlier of the last read's and the call's lease.
  let deadline = after(time, access.deadline - time.now());
  // The body, read and decided (`prepare`): from here only its encoding is kept, counted.
  let prepared: Prepared | undefined | Response = await prepare(held, length, deadline, grant, a);
  if (prepared instanceof Response) return prepared;
  const { api: sent, url: to, headers: upstreamHeaders, reservation } = prepared;
  let body: Uint8Array | undefined = prepared.body;
  prepared = undefined;

  const route: Route = a.path.split("?")[0]?.endsWith("/count_tokens") ? "count" : "generation";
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
    held.let();
    if (admitted._tag === "Ended" || time.now() >= access.deadline)
      return await held.leave(a.over());
    if (admitted._tag === "Wait") {
      await held.withdraw();
      if (time.now() >= access.deadline) return await held.leave(a.over());
    }
    const cap = admitted.cap;
    await held.event({ kind: "proxy-cap", cap });
    return answer(api, CAPPED.status, CAPPED.type, `proxy-cap: ${cap}: the job reached its cap`);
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
    body,
    signal: controller.signal,
    redirect: "manual",
  });
  body = undefined;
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
