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
}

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
  | { readonly _tag: "Capped"; readonly cap: Cap }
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
  readonly answered: (outcome: Outcome) => Promise<void>;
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
  /** Calls that ended without the provider's usage, each spending what it reserved. */
  cut: number;
  readonly events: Array<ProxyEvent>;
}

/** How long a waiting call may go without asking again before its place is forgotten. */
export const STALE_MS = 10_000;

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
  cut: 0,
  events: [],
  waiting: new Map(),
  next: 0,
  nextTicket: 0,
  dropped: 0,
});

/**
 * The record's rules over `k`, which each one changes in place: the port's methods, each given who
 * may call as the record reads it now. The record in memory and the runner's durable one both run
 * these, so a property tested of one holds of the other.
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
  return {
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
      const capped = (c: Cap): Admission => {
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
        const t = ticket !== undefined && k.waiting.has(ticket) ? ticket : ++k.nextTicket;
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
     * Every call still in flight cut, as at the job's end: what its result then reads. A call
     * waiting is told `Ended` when it asks again.
     */
    cutAll: () => {
      for (const id of [...k.inFlight.keys()]) release(id, k.inFlight.get(id) ?? 0);
    },
    answered: (outcome: Outcome) => {
      if (outcome === "refusal") k.refusals++;
      if (outcome === "model-response") k.responses++;
    },
    event: (e: ProxyEvent) => {
      if (k.events.length < EVENTS_KEPT) k.events.push(e);
      else k.dropped++;
    },
  };
};

/** `k` as text, for a row. */
export const encodeKept = (k: Kept): string =>
  JSON.stringify({
    ...k,
    inFlight: [...k.inFlight],
    leases: [...k.leases],
    waiting: [...k.waiting],
  });

/** A `Kept` back from its text; a fresh one for none. */
export const decodeKept = (text: string | undefined): Kept => {
  if (text === undefined) return emptyKept();
  const o = JSON.parse(text) as Omit<Kept, "inFlight" | "leases" | "waiting"> & {
    inFlight: Array<[number, number]>;
    leases: Array<[number, number]>;
    waiting: Array<[number, number]>;
  };
  return {
    ...o,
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
    access: async () => memory.access,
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
