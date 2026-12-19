// A job's record, as the model proxy keeps it: who may call, what each call may cost before it is
// sent and did cost after, and what the provider answered. The record decides spend and the
// refund from what the proxy itself saw, never from what the job says.
//
// The port is what the runner's durable object will serve, each method one short, serialised
// call: nothing in it waits. A call that must wait for room waits in the Worker, asking again
// (`handler.ts`). `memoryRecord` is the port's model, which the handler is tested against.
//
// Admission is one atomic step: the job running and before its deadline, then the caps, then the
// reservation counted in flight, so two calls never both take the last place. The spend cap is
// one inequality, over what the job has spent and could yet spend:
//
//     spent (settled + cut) + reserved in flight + this reservation ≤ cap
//
// A call that fits once those in flight settle waits; one that cannot fit even then
// (spent + this reservation > cap) is refused at once, naming the cap. Calls that wait are
// admitted in the order they came (each holds a ticket while it asks again), so smaller ones
// cannot pass a larger one for ever; a waiter that stops asking for `STALE_MS` is forgotten.
//
// Nothing in flight outlives its call: each admitted call holds its reservation until a lease
// (`until`, `Caps.callMs` from admission), which the handler's call does not run past. Whatever
// never reached the record by then (a settle or cut that failed, a reply to `admit` that never came
// back) is cut when the next call is admitted.
//
// What the record keeps of spend is what the job's result carries once its calls have ended
// (`summaryOf`): the amount in the job's unit, the tokens by kind of the settled calls, and the
// calls refused, answered and cut.
import { Metered, Price } from "@mergeloop/core";
import type { Provider } from "./grant.ts";
import { cutText } from "./json.ts";
import type { Unit } from "./meter.ts";
import type { Outcome } from "./relay.ts";
import type { Refusal } from "./request.ts";

/** The per-job caps (§6.2). The spend caps are pending the owner; these are the working values. */
export interface Caps {
  /** Generation requests forwarded. */
  readonly requests: number;
  /** `count_tokens` requests forwarded, apart from generation. */
  readonly counts: number;
  readonly inFlight: number;
  /** What a job may spend and have reserved, in dollars. Pending. */
  readonly usd: number;
  /** The same in weighted tokens, for an unpriced model or a ChatGPT plan. Pending. */
  readonly tokens: number;
  /** How long a call waits for room in flight before it is refused. */
  readonly waitMs: number;
  /** How long a call may run once admitted: its lease on its reservation. */
  readonly callMs: number;
}

export const CAPS: Caps = {
  requests: 1_000,
  counts: 1_000,
  inFlight: 10,
  usd: 50,
  tokens: 4_000_000,
  waitMs: 120_000,
  callMs: 30 * 60_000,
};

/** What the record knows of who may call: the job's token, whether it runs, until when. */
export interface Access {
  readonly token: string;
  readonly running: boolean;
  /** Epoch milliseconds. */
  readonly deadline: number;
  readonly provider: Provider;
  readonly model: string;
  /**
   * Whether the job's caps are spent, by route, as its record says when the access is read: a call
   * on a spent route is refused before anything is read of it or for it (`capsSpent`). None where
   * the record does not say, which holds nothing back.
   */
  readonly spent?: CapsSpent;
}

/** What a call was, as the record counts it: the relay's outcome, or refused for no credential. */
export type Answered = Outcome | "no-credential";

/** A cap a job spent, so that no further call can be admitted: its calls, its spend, or its credential. */
export type SpentCap = "requests" | "spend" | "credential";

/** Of each route, the cap that admits no further call for the job; none while one may be. */
export interface CapsSpent {
  readonly generation: SpentCap | undefined;
  readonly count: SpentCap | undefined;
}

/** How many calls of a job may be refused for want of a usable credential before none is read. */
export const NO_CREDENTIAL_MAX = 10;

/**
 * A job's token: `job_` and 32 random bytes in base64url (47 characters). Never all digits, and
 * longer than `SHORTEST_SECRET` (`reduce.ts`), so no digits slot of a built error can hold it.
 */
export const mintToken = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes));
  return `job_${b64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
};

/** Whether `access` lets a call in at `now`. */
export const live = (access: Access | undefined, now: number): access is Access =>
  access?.running === true && now < access.deadline;

/**
 * A cap that refuses at once: no settle can make room under it. `unit`: the call is metered in
 * another unit than the job's, fixed by its first admitted call.
 */
export type Cap = "requests" | "spend" | "unit";
/** A cap that a call waits on: room is made as calls in flight end. */
export type Room = "in-flight" | "exposure";

export type Admission =
  /** Admitted until `until`, epoch milliseconds: the call is aborted then, and the record cuts it. */
  | { readonly _tag: "Admitted"; readonly id: number; readonly until: number }
  /** Refused at once: by `cap`, or `in-flight` for a call past the calls let wait. */
  | { readonly _tag: "Capped"; readonly cap: Cap | "in-flight" }
  /** Ask again with `ticket`: its place among the calls waiting. */
  | { readonly _tag: "Wait"; readonly cap: Room; readonly ticket: number }
  /** The job has left `running`, or passed its deadline. */
  | { readonly _tag: "Ended" };

/** What a person reads in the job's events: a request refused, or a cap reached. */
export type ProxyEvent = Refusal | { readonly kind: "proxy-cap"; readonly cap: Cap | Room };

/**
 * The job record's port. Every write is one the properties rest on: the caller awaits each, and
 * hands each to the platform's own keeping past the response (the Worker's `ctx.waitUntil`), so
 * none is lost when the CLI's response ends or the isolate is let go.
 */
export interface JobRecord {
  readonly access: () => Promise<Access | undefined>;
  /**
   * Admits one call costing up to `amount` in `unit` at `now`, or says why not. Never waits: a
   * call told to wait asks again with its `ticket`. Each call in flight whose lease has passed is
   * cut first.
   */
  readonly admit: (
    route: "generation" | "count",
    unit: Unit,
    amount: number,
    now: number,
    ticket?: number,
  ) => Promise<Admission>;
  /** A waiting call gave up: its place is let go. */
  readonly withdraw: (ticket: number) => Promise<void>;
  /**
   * The call cost `amount`, for the tokens of `usage` (none for a call settled at nothing): its
   * reservation is released, the amount spent. None once it ended.
   */
  readonly settle: (id: number, amount: number, usage?: Price.Usage) => Promise<void>;
  /** The call ended unsettled: its reservation is spent. None once it ended. */
  readonly cut: (id: number) => Promise<void>;
  readonly answered: (outcome: Answered) => Promise<void>;
  readonly event: (event: ProxyEvent) => Promise<void>;
  /** Whether the job has left `running`: its calls in flight are then aborted. */
  readonly ended: () => Promise<boolean>;
}

/** What the in-memory record holds, for its tests to read. */
export interface Memory {
  access: Access | undefined;
  requests: number;
  counts: number;
  /** Reservations of the calls in flight, by id. */
  readonly inFlight: Map<number, number>;
  /** Each call in flight's lease, by id: when the record cuts it. */
  readonly leases: Map<number, number>;
  /** What the job's spend is counted in: the first admitted call's, as every call's is the grant's. */
  unit: Unit | undefined;
  spent: number;
  /** The settled calls' tokens, by kind. */
  tokens: Price.Usage;
  refusals: number;
  responses: number;
  /** Calls refused for want of a usable credential, up to `NO_CREDENTIAL_MAX`. */
  noCredential: number;
  /** Calls that ended without the provider's usage, each spending what it reserved. */
  cut: number;
  readonly events: Array<ProxyEvent>;
}

/** How long a waiting call may go without asking again before its place is forgotten. */
export const STALE_MS = 10_000;

/**
 * Of each route, whether `k`'s record can admit no further call for the job under `caps`: its
 * count of that route's calls at its cap, its spend at its unit's cap, or its calls refused for want
 * of a credential at `NO_CREDENTIAL_MAX`. Read by the same numbers `admit` refuses by.
 */
export const capsSpent = (
  k: Pick<Kept, "requests" | "counts" | "unit" | "spent" | "noCredential">,
  caps: Caps = CAPS,
): CapsSpent => {
  const spend = k.unit !== undefined && k.spent >= (k.unit === "usd" ? caps.usd : caps.tokens);
  const unusable = k.noCredential >= NO_CREDENTIAL_MAX;
  return {
    generation: unusable
      ? "credential"
      : k.requests >= caps.requests
        ? "requests"
        : spend
          ? "spend"
          : undefined,
    count: unusable ? "credential" : k.counts >= caps.counts ? "requests" : undefined,
  };
};

/** The refund rule: a provider refused at least once and no model ever answered. */
export const unavailable: (m: Pick<Memory, "refusals" | "responses">) => boolean =
  Metered.unavailable;

/** What of the record a job's result carries: its spend, and what the refund rule reads. */
export type Meter = Pick<Memory, "unit" | "spent" | "tokens" | "refusals" | "responses" | "cut"> & {
  readonly access: Pick<Access, "model"> | undefined;
};

/**
 * The job's spend as its result carries it, read once its calls have ended (settled, or cut at the
 * job's end); none for a record never granted a model, which no call could reach. The model is
 * the grant's, never one the job named.
 */
export const summaryOf = (m: Meter): Metered.Summary | undefined =>
  m.access === undefined
    ? undefined
    : {
        unit: m.unit ?? null,
        amount: m.spent,
        tokens: { ...m.tokens },
        model: m.access.model,
        refusals: m.refusals,
        responses: m.responses,
        cut: m.cut,
      };

const add = (a: Price.Usage, b: Price.Usage): Price.Usage => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  cacheWriteLong: a.cacheWriteLong + b.cacheWriteLong,
  output: a.output + b.output,
});

/** How many of a job's events its record keeps; past them it counts the rest, unkept. */
export const EVENTS_KEPT = 64;
/** The longest text of an event's the record keeps, in UTF-16 code units; past it, cut. */
export const EVENT_TEXT_MAX = 128;
/** How far the count of events past `EVENTS_KEPT` goes; past it, an event changes nothing. */
export const DROPPED_MAX = 1_000;
/**
 * How far the count of the provider's refusals goes; past it, another changes nothing. The refund
 * rule asks only whether any refusal was counted (and no model answered), so a count stopped here
 * reads to it as one that went on.
 */
export const REFUSALS_MAX = 1_000;
/**
 * How many calls may wait for room at once. One past it is refused at once as a call that waited
 * its time out is (`in-flight`): a cap the job program already takes, and no provider's refusal.
 */
export const WAITING_MAX = 64;
/**
 * The most the record's row can come to, in bytes of its JSON: its events at their bound, each
 * text cut and every character at its longest escape, with the calls waiting and in flight at
 * theirs. A test fills each to its bound and holds the row to this.
 */
export const KEPT_BYTES_MAX = 256 * 1024;

/**
 * What a job's record keeps between calls, besides who may call: what `Memory` holds, the calls
 * waiting for room (by ticket, with when each last asked), the ids last given, and the events past
 * `EVENTS_KEPT`. One shape for the record in memory and the one the runner keeps durably.
 */
export interface Kept extends Omit<Memory, "access"> {
  readonly waiting: Map<number, number>;
  next: number;
  nextTicket: number;
  dropped: number;
  /** Read for the job's result: from then on, nothing changes the record. */
  closed: boolean;
}

export const emptyKept = (): Kept => ({
  requests: 0,
  counts: 0,
  inFlight: new Map(),
  leases: new Map(),
  unit: undefined,
  spent: 0,
  tokens: Price.EMPTY_USAGE,
  refusals: 0,
  responses: 0,
  noCredential: 0,
  cut: 0,
  events: [],
  waiting: new Map(),
  next: 0,
  nextTicket: 0,
  dropped: 0,
  closed: false,
});

/**
 * The record's rules over `k`, which each one changes in place: the port's methods, each given who
 * may call as the record reads it now. The record in memory and the runner's durable one both run
 * these, so a property tested of one holds of the other. Once the record is closed (`close`, for
 * the job's result), none changes it: `admit` answers `Ended`, and the rest do nothing.
 */
export const rules = (k: Kept, caps: Caps = CAPS) => {
  /** Ends call `id` at `spent`: settled with the provider's `usage`, else cut. */
  const release = (id: number, spent: number, usage?: Price.Usage) => {
    k.leases.delete(id);
    if (!k.inFlight.delete(id)) return;
    k.spent += spent;
    if (usage === undefined) k.cut++;
    else k.tokens = add(k.tokens, usage);
  };
  const reserved = () => [...k.inFlight.values()].reduce((a, b) => a + b, 0);
  const open = {
    admit: (
      access: Access | undefined,
      route: "generation" | "count",
      unit: Unit,
      amount: number,
      now: number,
      ticket?: number,
    ): Admission => {
      for (const [t, asked] of k.waiting) if (now - asked > STALE_MS) k.waiting.delete(t);
      for (const [id, until] of k.leases) if (now >= until) release(id, k.inFlight.get(id) ?? 0);
      const leave = () => {
        if (ticket !== undefined) k.waiting.delete(ticket);
      };
      if (!live(access, now)) {
        leave();
        return { _tag: "Ended" };
      }
      const cap = unit === "usd" ? caps.usd : caps.tokens;
      const capped = (c: Cap | "in-flight"): Admission => {
        leave();
        return { _tag: "Capped", cap: c };
      };
      // A job's spend is counted in one unit: a call in another is refused, never converted. The
      // credential is read again on every call, so a workspace that moves from its key to its
      // ChatGPT plan, or back, mid-job would otherwise meter dollars and tokens as one amount.
      if (k.unit !== undefined && k.unit !== unit) return capped("unit");
      if (route === "generation" ? k.requests >= caps.requests : k.counts >= caps.counts)
        return capped("requests");
      if (k.spent + amount > cap) return capped("spend");
      const wait = (room: Room): Admission => {
        const known = ticket !== undefined && k.waiting.has(ticket);
        // A newcomer past the calls let wait is refused at once, as one that waited its time out.
        if (!known && k.waiting.size >= WAITING_MAX) return capped("in-flight");
        const t = known ? ticket : ++k.nextTicket;
        k.waiting.set(t, now);
        return { _tag: "Wait", cap: room, ticket: t };
      };
      // An older waiter goes first.
      const oldest = k.waiting.keys().next();
      if (!oldest.done && oldest.value !== ticket)
        return wait(k.inFlight.size >= caps.inFlight ? "in-flight" : "exposure");
      if (k.inFlight.size >= caps.inFlight) return wait("in-flight");
      if (k.spent + reserved() + amount > cap) return wait("exposure");
      leave();
      if (route === "generation") k.requests++;
      else k.counts++;
      k.unit ??= unit;
      const id = ++k.next;
      const until = now + caps.callMs;
      k.inFlight.set(id, amount);
      k.leases.set(id, until);
      return { _tag: "Admitted", id, until };
    },
    withdraw: (ticket: number) => {
      k.waiting.delete(ticket);
    },
    settle: (id: number, amount: number, usage: Price.Usage = Price.EMPTY_USAGE) =>
      release(id, amount, usage),
    cut: (id: number) => release(id, k.inFlight.get(id) ?? 0),
    /**
     * The record read for the job's result: every call still in flight cut first, then closed, so
     * what it says then stands. With none left in flight, a settle or cut after has nothing to
     * end; a call waiting is told `Ended` when it asks again.
     */
    close: () => {
      for (const id of [...k.inFlight.keys()]) release(id, k.inFlight.get(id) ?? 0);
      k.closed = true;
    },
    answered: (outcome: Answered) => {
      // A call refused for want of a credential is a refusal too: no model ran it.
      if (outcome === "no-credential" && k.noCredential < NO_CREDENTIAL_MAX) k.noCredential++;
      if ((outcome === "refusal" || outcome === "no-credential") && k.refusals < REFUSALS_MAX)
        k.refusals++;
      if (outcome === "model-response") k.responses++;
    },
    /** An event kept with each of its texts cut to `EVENT_TEXT_MAX`, whoever wrote it. */
    event: (e: ProxyEvent) => {
      if (k.events.length < EVENTS_KEPT)
        k.events.push(
          Object.fromEntries(
            Object.entries(e).map(([key, v]) => [
              key,
              typeof v === "string" ? cutText(v, EVENT_TEXT_MAX) : v,
            ]),
          ) as unknown as ProxyEvent,
        );
      else if (k.dropped < DROPPED_MAX) k.dropped++;
    },
  };
  // Closed, checked once for every rule: `admit` answers `Ended`, and the rest change nothing.
  const ENDED: Admission = { _tag: "Ended" };
  const unlessClosed =
    <A extends ReadonlyArray<unknown>, R>(f: (...a: A) => R, closed: R) =>
    (...a: A): R =>
      k.closed ? closed : f(...a);
  return {
    admit: unlessClosed(open.admit, ENDED),
    withdraw: unlessClosed(open.withdraw, undefined),
    settle: unlessClosed(open.settle, undefined),
    cut: unlessClosed(open.cut, undefined),
    close: unlessClosed(open.close, undefined),
    answered: unlessClosed(open.answered, undefined),
    event: unlessClosed(open.event, undefined),
  };
};

/** `k` as its row holds it: plain JSON values, encoded once by whoever stores it. */
export type KeptRow = Omit<Kept, "inFlight" | "leases" | "waiting" | "unit"> & {
  readonly unit: Unit | null;
  readonly inFlight: ReadonlyArray<readonly [number, number]>;
  readonly leases: ReadonlyArray<readonly [number, number]>;
  readonly waiting: ReadonlyArray<readonly [number, number]>;
};

export const encodeKept = (k: Kept): KeptRow => ({
  ...k,
  unit: k.unit ?? null,
  inFlight: [...k.inFlight],
  leases: [...k.leases],
  waiting: [...k.waiting],
});

/** A row the record cannot read: no record is made of it, never one that spent nothing. */
export class KeptUnreadable extends Error {}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isPairs = (v: unknown): v is ReadonlyArray<readonly [number, number]> =>
  Array.isArray(v) && v.every((p) => Array.isArray(p) && p.length === 2 && p.every(isNumber));
const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const TOKEN_KINDS = Object.keys(Price.EMPTY_USAGE);

/** Every field of a row, and what it must be: nothing more, nothing less, nothing defaulted. */
const ROW_FIELDS: Readonly<Record<keyof KeptRow, (v: unknown) => boolean>> = {
  requests: isNumber,
  counts: isNumber,
  inFlight: isPairs,
  leases: isPairs,
  unit: (v) => v === null || v === "usd" || v === "tokens",
  spent: isNumber,
  tokens: (v) =>
    isObject(v) &&
    Object.keys(v).length === TOKEN_KINDS.length &&
    TOKEN_KINDS.every((kind) => isNumber(v[kind])),
  refusals: isNumber,
  responses: isNumber,
  noCredential: isNumber,
  cut: isNumber,
  events: (v) => Array.isArray(v) && v.every((e) => isObject(e) && typeof e.kind === "string"),
  waiting: isPairs,
  next: isNumber,
  nextTicket: isNumber,
  dropped: isNumber,
  closed: (v) => typeof v === "boolean",
};

/**
 * A `Kept` back from its row; a fresh one for none. The row is read whole or not at all: every
 * field named, each of its kind, and none else, or it is refused (`KeptUnreadable`), never read
 * as a record that spent nothing. A field a later version adds is added here with its own default,
 * by name.
 */
export const decodeKept = (given: unknown): Kept => {
  if (given === undefined) return emptyKept();
  if (!isObject(given)) throw new KeptUnreadable("the proxy's record is not a record");
  // Added later: a row written before it had none refused.
  const row = "noCredential" in given ? given : { ...given, noCredential: 0 };
  const fields = Object.keys(ROW_FIELDS) as Array<keyof KeptRow>;
  for (const key of Object.keys(row))
    if (!(key in ROW_FIELDS)) throw new KeptUnreadable(`the proxy's record has no ${key}`);
  for (const key of fields)
    if (!ROW_FIELDS[key](row[key]))
      throw new KeptUnreadable(`the proxy's record's ${key} cannot be read`);
  const o = row as unknown as KeptRow;
  return {
    ...o,
    tokens: { ...o.tokens },
    events: [...o.events],
    unit: o.unit ?? undefined,
    inFlight: new Map(o.inFlight),
    leases: new Map(o.leases),
    waiting: new Map(o.waiting),
  };
};

/** The record kept in memory, with `caps`. */
export const memoryRecord = (
  access: Access | undefined,
  caps: Caps = CAPS,
): { record: JobRecord; memory: Memory } => {
  const memory: Memory & Kept = { access, ...emptyKept() };
  const r = rules(memory, caps);
  const record: JobRecord = {
    access: async () =>
      memory.access === undefined
        ? undefined
        : { ...memory.access, spent: capsSpent(memory, caps) },
    admit: async (route, unit, amount, now, ticket) =>
      r.admit(memory.access, route, unit, amount, now, ticket),
    withdraw: async (ticket) => r.withdraw(ticket),
    settle: async (id, amount, usage) => r.settle(id, amount, usage),
    cut: async (id) => r.cut(id),
    answered: async (outcome) => r.answered(outcome),
    event: async (e) => r.event(e),
    ended: async () => memory.access?.running !== true,
  };
  return { record, memory };
};
