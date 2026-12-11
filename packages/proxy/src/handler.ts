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
// One scope (`Held`) owns what a call takes: its room for the body, its place waiting for room, and
// its reservation once admitted, and it hears the CLI hang up, from the call's start until its
// answer's body is the relay's stream, whose cancel then hears it. Whichever way the call leaves,
// the scope lets go of what it still holds, once: the room, the place withdrawn, the reservation
// settled at nothing when nothing was sent. Once the CLI has gone, nothing more is asked of the
// provider, nothing is recorded but what lets go, and the provider's call is aborted. A call is
// charged only if it was sent while the CLI was there and the job before its deadline. What the
// record admitted in a reply that never came back is not known here: it stays counted until the
// job ends, never less than spent.
//
// Memory: `Bodies` counts one copy of each body, its stated length, against the job's bound and the
// isolate's (`bodies.ts`). The bytes read are let go once decided, and their encoding, never longer,
// is held until the upstream call has taken it, before the answer is relayed. A body is parsed and
// decided in one synchronous step, so the second copy and its parse tree live only within that
// step, and at most one such step runs in an isolate at a time.
//
// Every write to the record is awaited and handed to `waitUntil`, the platform's own keeping past
// the response (the Worker's `ctx.waitUntil`): none rests on a timer or on the isolate living on.
//
// Every time it reads, waits on, polls at or gives up at is the `Clock`'s: the platform's
// (`REAL_CLOCK`), or a test's, which moves only when told, so no test waits on, or races, the
// machine's own time.

import type { Bodies, Hold } from "./bodies.ts";
import type { Api, Credential, Provider, Upstreams } from "./grant.ts";
import { type Access, type Admission, CAPS, type JobRecord, live } from "./job.ts";
import { type Reservation, reserve } from "./meter.ts";
import { type Ledger, type Outcome, relay } from "./relay.ts";
import { type Decided, decide, decideWithoutGrant, errorBody, type Incoming } from "./request.ts";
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

/** The time the proxy reads, and what it waits for. */
export interface Clock {
  readonly now: () => number;
  /** Resolves `ms` from now, or at once when `signal` aborts. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** A signal that aborts `ms` from now. */
  readonly after: (ms: number) => AbortSignal;
  /** Runs `tick` every `ms` until `signal` aborts. */
  readonly every: (ms: number, tick: () => void, signal: AbortSignal) => void;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** The platform's own time. */
export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  sleep,
  after: (ms) => AbortSignal.timeout(Math.max(0, ms)),
  every: (ms, tick, signal) => {
    if (signal.aborted) return;
    const t = setInterval(tick, ms);
    signal.addEventListener("abort", () => clearInterval(t), { once: true });
  },
};

/** Runs `then` when `signal` aborts, at once if it already has. */
const onAbort = (signal: AbortSignal, then: () => void) => {
  if (signal.aborted) then();
  else signal.addEventListener("abort", then, { once: true });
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
  /** A write the properties rest on: awaited, and kept past the response. */
  const durable = <T>(p: Promise<T>): Promise<T> => {
    proxy.waitUntil(p);
    return p;
  };
  const held = new Held(proxy.record, durable, request.signal);
  const refuse = async (res: Response) => {
    await request.body?.cancel().catch(() => {});
    return res;
  };
  const refused = async (d: {
    status: number;
    body: string;
    refusal: Parameters<JobRecord["event"]>[0] | undefined;
  }) => {
    const refusal = d.refusal;
    if (refusal !== undefined) await held.write(() => proxy.record.event(refusal));
    return refuse(
      new Response(d.body, { status: d.status, headers: { "content-type": "application/json" } }),
    );
  };
  const over = () =>
    refuse(answer(api, OVER.status, OVER.type, "the job has ended, or this is not its token"));
  const gone = () =>
    refuse(
      answer(api, 400, "invalid_request_error", "the request was given up before it was sent"),
    );

  const clock = proxy.clock ?? REAL_CLOCK;
  try {
    const access = await held.step(proxy.record.access());
    if (!live(access, clock.now())) return await over();
    const blank: Incoming = { method: request.method, path, headers, body: undefined };
    const front = decideWithoutGrant(blank, proxy.shapes);
    if (front?._tag === "Local") return new Response(null, { status: front.status });
    const token = headers["x-api-key"] ?? headers.authorization?.replace(/^Bearer /, "") ?? "";
    if (!same(token, access.token)) return await over();
    if (front?._tag === "Refused") return await refused(front);

    const stated = headers["content-length"];
    if (stated === undefined)
      return await refuse(answer(api, 411, "invalid_request_error", "a body without a length"));
    if (!/^\d{1,9}$/.test(stated))
      return await refuse(answer(api, 400, "invalid_request_error", "a length that is no number"));
    const length = Number(stated);
    if (length > MAX_BODY)
      return await refuse(answer(api, 413, "request_too_large", `a body over ${MAX_BODY} bytes`));

    const credential = await held.step(proxy.credential(access.provider));
    if (credential === null) {
      await held.write(() => proxy.record.answered("refusal"));
      return await refuse(
        answer(
          api,
          401,
          "authentication_error",
          "the workspace has no credential for the job's model",
        ),
      );
    }
    return await forward(proxy, request, clock, access, credential, length, held, {
      api,
      path,
      blank,
      durable,
      refuse,
      refused,
      over,
      gone,
    });
  } catch (e) {
    if (e instanceof Gone) return await gone();
    throw e;
  } finally {
    await held.release();
  }
};

/** The CLI hung up: the call leaves, holding nothing. */
class Gone extends Error {}

/** What one call holds, let go once whichever way it leaves; and whether its CLI has gone. */
class Held {
  private hold: Hold | undefined;
  private ticket: number | undefined;
  private admitted: number | undefined;
  private readonly record: JobRecord;
  private readonly durable: <T>(p: Promise<T>) => Promise<T>;
  /** The CLI's request: its abort is the CLI hanging up. */
  readonly signal: AbortSignal;
  /** Run when the CLI hangs up, until the answer's body is the relay's stream. */
  private readonly hangUps = new Set<() => void>();
  private readonly heard = () => {
    for (const f of this.hangUps) f();
  };
  constructor(record: JobRecord, durable: <T>(p: Promise<T>) => Promise<T>, signal: AbortSignal) {
    this.record = record;
    this.durable = durable;
    this.signal = signal;
    signal.addEventListener("abort", this.heard, { once: true });
  }
  /** `p` awaited; then, if the CLI has gone meanwhile, the call leaves (`Gone`). */
  async step<T>(p: Promise<T>): Promise<T> {
    const v = await p;
    if (this.signal.aborted) throw new Gone();
    return v;
  }
  /** A write of what the CLI caused, before it went: none once it has (`Gone`). */
  async write<T>(write: () => Promise<T>): Promise<T> {
    if (this.signal.aborted) throw new Gone();
    return this.durable(write());
  }
  /** `f` run if the CLI hangs up while this scope hears it, at once if it already has. */
  onHangUp(f: () => void) {
    if (this.signal.aborted) f();
    else this.hangUps.add(f);
  }
  /** The answer's body is the relay's stream now: its cancel hears the CLI. */
  handOff() {
    this.signal.removeEventListener("abort", this.heard);
    this.hangUps.clear();
  }
  room(hold: Hold) {
    this.hold = hold;
  }
  /** Gives back part of the body's room, or all of it. */
  let(bytes?: number) {
    this.hold?.release(bytes);
  }
  waiting(ticket: number | undefined) {
    this.ticket = ticket;
  }
  admit(id: number) {
    this.ticket = undefined;
    this.admitted = id;
  }
  /** The reservation, now the ledger's: no longer this scope's to release. */
  sent(): number {
    const id = this.admitted as number;
    this.admitted = undefined;
    return id;
  }
  /** Everything still held, let go: each part whatever another part does. */
  async release() {
    this.handOff();
    const { hold, ticket, admitted } = this;
    this.hold = undefined;
    this.ticket = undefined;
    this.admitted = undefined;
    try {
      hold?.release();
    } finally {
      // Asked once here, whether or not the call's own ask failed: a waiter that stops asking is
      // forgotten by the record in time all the same (`STALE_MS`).
      if (ticket !== undefined) await this.durable(this.record.withdraw(ticket)).catch(() => {});
      // Admitted and never sent: nothing was spent.
      if (admitted !== undefined)
        await this.durable(this.record.settle(admitted, 0)).catch(() => {});
    }
  }
}

interface Answers {
  readonly api: Api;
  readonly path: string;
  readonly blank: Incoming;
  readonly durable: <T>(p: Promise<T>) => Promise<T>;
  readonly refuse: (res: Response) => Promise<Response>;
  readonly refused: (d: {
    status: number;
    body: string;
    refusal: Parameters<JobRecord["event"]>[0] | undefined;
  }) => Promise<Response>;
  readonly over: () => Promise<Response>;
  readonly gone: () => Promise<Response>;
}

/** The call from its body to the provider's answer, everything it takes owned by `held`. */
const forward = async (
  proxy: ModelProxy,
  request: Request,
  clock: Clock,
  access: Access,
  credential: Credential,
  length: number,
  held: Held,
  a: Answers,
): Promise<Response> => {
  const { api, durable } = a;
  const grant = { provider: access.provider, model: access.model, credential };
  // The job's deadline, as the latest read of its access says it: the first read's for the body and
  // the wait for room, the last read's once the call is sent.
  let deadline = clock.after(access.deadline - clock.now());
  // The body: its turn waited for until the deadline, then read in time; held as counted, for the
  // job and the isolate; decided in one step, then only its encoding kept.
  const hold = await proxy.bodies
    .acquire(proxy.job, length, AbortSignal.any([held.signal, deadline]))
    .catch(() => undefined);
  if (hold !== undefined) held.room(hold);
  await held.step(Promise.resolve());
  if (hold === undefined) return a.over();
  const reading = AbortSignal.any([held.signal, deadline, clock.after(proxy.bodyMs ?? BODY_MS)]);
  const raw = await held.step(readExactly(request.body, length, reading));
  if (raw === undefined) {
    held.let();
    return deadline.aborted
      ? a.over()
      : reading.aborted
        ? a.refuse(answer(api, 408, "timeout_error", "the body did not arrive in time"))
        : a.refuse(answer(api, 400, "invalid_request_error", "a body not of its stated length"));
  }
  // Decided in one synchronous step: one body is parsed at a time in an isolate, by construction.
  let prepared: Prepared | Exclude<Decided, { readonly _tag: "Forward" }> | undefined = (() => {
    const d = decide({ ...a.blank, body: raw }, grant, proxy.shapes, proxy.upstreams);
    if (d._tag !== "Forward") return d;
    const r = reserve(d.api, grant, d.value, d.body.length);
    // Only what is sent is kept: the parsed value and the bytes read are let go here.
    return {
      _tag: "Prepared" as const,
      api: d.api,
      url: d.url,
      headers: d.headers,
      body: d.body,
      reservation: r,
    };
  })();
  if (prepared._tag !== "Prepared") {
    held.let();
    return prepared._tag === "Local"
      ? new Response(null, { status: prepared.status })
      : a.refused(prepared);
  }
  // What is sent is the encoding of what was checked: the pinned CLIs' own bytes, or fewer where
  // their offered search was taken out. One longer than what was read is no CLI's, and is not sent.
  if (prepared.body.length > length) {
    held.let();
    return answer(api, 400, "invalid_request_error", "a body that encodes longer than it was sent");
  }
  held.let(length - prepared.body.length);
  const { api: sent, url: to, headers: upstreamHeaders, reservation } = prepared;
  let body: Uint8Array | undefined = prepared.body;
  prepared = undefined;

  const route = a.path.split("?")[0]?.endsWith("/count_tokens") ? "count" : "generation";
  const [first, last] = proxy.waitStepsMs ?? WAIT_STEPS_MS;
  // Waiting for room, in turn: never past the deadline; a CLI that hangs up leaves its place.
  let admitted: Admission;
  let ticket: number | undefined;
  for (let step = first, waited = 0; ; step = Math.min(2 * step, last)) {
    admitted = await durable(
      proxy.record.admit(route, reservation.unit, reservation.amount, clock.now(), ticket),
    );
    if (admitted._tag === "Admitted") held.admit(admitted.id);
    else held.waiting(admitted._tag === "Wait" ? admitted.ticket : undefined);
    await held.step(Promise.resolve());
    if (admitted._tag !== "Wait") break;
    ticket = admitted.ticket;
    const left = access.deadline - clock.now();
    if (waited >= (proxy.waitMs ?? CAPS.waitMs) || left <= 0) break;
    await held.step(clock.sleep(Math.min(step, left), held.signal));
    waited += step;
  }
  if (admitted._tag !== "Admitted") {
    held.let();
    if (admitted._tag === "Ended" || clock.now() >= access.deadline) return a.over();
    if (admitted._tag === "Wait") {
      await held.step(durable(proxy.record.withdraw(admitted.ticket)));
      held.waiting(undefined);
      if (clock.now() >= access.deadline) return a.over();
    }
    await held.write(() => proxy.record.event({ kind: "proxy-cap", cap: admitted.cap }));
    return answer(
      api,
      CAPPED.status,
      CAPPED.type,
      `proxy-cap: ${admitted.cap}: the job reached its cap`,
    );
  }

  // The job asked again at the last moment: nothing is sent for a job that has ended, and the
  // deadline is the one this read gives.
  const now = await held.step(proxy.record.access());
  if (!live(now, clock.now()) || now === undefined) return a.over();
  deadline = clock.after(now.deadline - clock.now());

  const controller = new AbortController();
  const abort = () => controller.abort();
  let jobEnded = false;
  const stopped = new AbortController();
  const stop = () => stopped.abort();
  const end = () => {
    if (stopped.signal.aborted) return;
    jobEnded = true;
    stop();
    abort();
  };
  onAbort(deadline, end);
  held.onHangUp(abort);
  // Sent only while the CLI is there and the job before its deadline: else nothing is charged.
  if (controller.signal.aborted) {
    stop();
    return jobEnded ? a.over() : a.gone();
  }
  clock.every(
    proxy.pollMs ?? POLL_MS,
    () => {
      proxy.record.ended().then(
        (ended) => ended && end(),
        () => {},
      );
    },
    stopped.signal,
  );
  const id = held.sent();
  // One settle or one cut, the first asked for; what the call was, unless the CLI has gone and it
  // would be a refusal, which the CLI's going caused.
  let ended = false;
  const once = async (write: () => Promise<void>) => {
    if (ended) return;
    ended = true;
    stop();
    await durable(write());
  };
  const ledger: Ledger = {
    settle: (amount) => once(() => proxy.record.settle(id, amount)),
    cut: () => once(() => proxy.record.cut(id)),
    answered: async (outcome: Outcome) => {
      if (route !== "generation") return;
      if (outcome === "refusal" && held.signal.aborted) return;
      await durable(proxy.record.answered(outcome));
    },
  };
  let upstream: Response;
  try {
    upstream = await proxy.fetch(to, {
      method: "POST",
      headers: upstreamHeaders,
      body,
      signal: controller.signal,
      redirect: "manual",
    });
  } catch {
    await ledger.cut();
    // Not reached, before any output: the provider's failure, unless the job ended it or the
    // CLI hung up.
    await ledger.answered(jobEnded || held.signal.aborted ? "other" : "refusal");
    return answer(api, 502, "api_error", "the model API could not be reached");
  } finally {
    // The upstream call has taken the body: it and its room are let go before the answer is read.
    body = undefined;
    held.let();
  }
  const call = {
    api: sent,
    grant,
    token: access.token,
    ledger,
    abort,
    endedByJob: () => jobEnded,
    writes: reservation.writes,
  };
  if (upstream.status >= 200 && upstream.status <= 299) {
    const res = await relay(call, upstream);
    // The CLI went as the provider answered: its answer goes nowhere, and the relay's cancel cuts
    // the call, sent, as the CLI's own hang-up.
    if (held.signal.aborted) {
      await res.body?.cancel().catch(() => {});
      throw new Gone();
    }
    // From here the answer's body is the relay's stream: its cancel hears the CLI.
    held.handOff();
    return res;
  }
  // Any other answer is read whole before it is answered: a CLI that goes meanwhile ends the call
  // here, settled at nothing, as the provider did not run it.
  let left!: () => void;
  const going = new Promise<"gone">((resolve) => {
    left = () => resolve("gone");
  });
  held.onHangUp(left);
  const answered = await Promise.race([relay(call, upstream), going]);
  if (answered === "gone") {
    abort();
    await ledger.settle(0);
    throw new Gone();
  }
  return answered;
};
