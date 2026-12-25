// Stripe's API in memory, as an `HttpClient`, for the billing routes run as real: customers,
// checkout and portal sessions, subscriptions, and the prorations a seat change makes. Honest
// about what the properties turn on, as Stripe's public documentation states it
// (docs.stripe.com/api/idempotent_requests, docs.stripe.com/error-low-level,
// docs.stripe.com/billing/subscriptions/prorations, docs.stripe.com/api/checkout/sessions):
//
// - A request whose `Authorization` is not `Bearer` and the key is refused, 401.
// - A POST with an `Idempotency-Key` saves its status and body once the endpoint starts executing,
//   success or failure (a 500 too); a repeat with the same key and parameters gets that answer
//   and executes nothing; other parameters get 400 `idempotency_error`. One that fails
//   validation, meets an outage before executing, or arrives while a request of the same key is
//   still executing (409, `Stripe-Should-Retry: true`) saves nothing. Keys are kept "at least 24
//   hours": here, until a test forgets them (`forgetKeys`). A GET's key does nothing.
// - A canceled subscription refuses an update, 400. `create_prorations` prorates every change of
//   quantity, a rise charged and a fall credited, and nothing during a trial.
// - Lists are newest first and see every write before them.
// - Faults, by request: an outage (a 5xx, 429 or 409 before executing), a 500 after executing
//   (saved), a request slow to execute (others of its key meet 409 meanwhile), a reply lost after
//   executing, a 200 garbled, a redirect, a reply that never comes, and a Worker cut before or
//   after the request is executed.
//
// What it assumes that the documentation does not say, listed in `Stripe.ts`: a session's URL is
// fixed at creation and `null` once it is not open; expiring a session that is not open is 400;
// two objects made in the same second list in the order they were made; `Stripe-Should-Retry` is
// sent only on an in-flight 409 and where a test sets it.
import { createHmac } from "node:crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  type HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { Stripe, type StripeConfig } from "../src/index.ts";

export const KEY = "sk_test_PLANTED0stripe0secret0key0f6";
export const WEBHOOK_SECRET = "whsec_PLANTED0stripe0webhook0secret0g7";
export const PRICE = "price_seat";
/** MergeLoop's product: the seat's price's, and any price MergeLoop's seat moves to. */
export const PRODUCT = "prod_mergeloop";
const DAY_MS = 24 * 60 * 60_000;

export const CONFIG: StripeConfig = {
  secretKey: Redacted.make(KEY),
  webhookSecret: Redacted.make(WEBHOOK_SECRET),
  price: PRICE,
};

/** One request as it reached Stripe. */
export interface StripeCall {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** `fetch`'s redirect mode the request was sent with. */
  readonly redirect: string | undefined;
}

/** A fault for a request: before it executes, or after. */
export type Fault =
  | {
      readonly kind: "outage";
      readonly status: number;
      readonly shouldRetry?: "true" | "false";
      /** Stripe's `error.message`: by default, that Stripe is having trouble. */
      readonly message?: string;
      /** Stripe's `error.type`: by default, `invalid_request_error`. */
      readonly type?: string;
    }
  | { readonly kind: "failsExecuted" }
  /** The endpoint fails before making anything, and Stripe keeps that 500 under the key. */
  | { readonly kind: "failsSaved" }
  /** Executes after `ms`: a request of the same key arriving meanwhile meets 409. */
  | { readonly kind: "slow"; readonly ms: number }
  | { readonly kind: "lose" }
  /** Executed, and its answer garbled on the way: a 200 whose body is no JSON. */
  | { readonly kind: "garble" }
  | { readonly kind: "redirect"; readonly status: number; readonly location: string }
  | { readonly kind: "hang" }
  /** Answered as given, the endpoint never reached: a body Stripe would not send, say. */
  | { readonly kind: "answer"; readonly status: number; readonly body: unknown }
  | { readonly kind: "cut"; readonly applied: boolean };

interface Rule {
  readonly when: (c: StripeCall) => boolean;
  readonly fault: Fault;
  left: number;
}

export interface Session {
  readonly id: string;
  readonly url: string;
  status: "open" | "complete" | "expired";
  readonly form: URLSearchParams;
  readonly customer: string | null;
  readonly createdAt: number;
  readonly seq: number;
  subscription: string | null;
}

export interface Sub {
  readonly id: string;
  readonly customer: string;
  item: string;
  price: string;
  quantity: number;
  status: string;
  trialEnd: number | null;
  metadata: Record<string, string>;
  /** Unix seconds. */
  created: number;
  readonly seq: number;
}

type Answer = readonly [number, unknown];

const error = (status: number, message: string, type = "invalid_request_error"): Answer => [
  status,
  { error: { message, type } },
];

/** Metadata a form sets under `prefix`: `prefix[metadata][k]=v`. */
const metadataOf = (form: URLSearchParams, prefix: string) =>
  Object.fromEntries(
    [...form]
      .filter(([k]) => k.startsWith(`${prefix}[`) && k.endsWith("]"))
      .map(([k, v]) => [k.slice(prefix.length + 1, -1), v]),
  );

export class FakeStripe {
  readonly calls: Array<StripeCall> = [];
  readonly sessions = new Map<string, Session>();
  readonly subscriptions = new Map<string, Sub>();
  readonly customers = new Map<string, Record<string, string>>([
    ["cus_ws1", { installation_id: "1" }],
    ["cus_planted0ws2", { installation_id: "2" }],
  ]);
  /** Each proration: a change of quantity billed (a rise) or credited (a fall). */
  readonly prorations: Array<{ readonly sub: string; readonly from: number; readonly to: number }> =
    [];
  portals = 0;
  /** Each price's product: a price's product never changes (`docs.stripe.com/api/prices/update`). */
  readonly prices = new Map<string, string>([
    [PRICE, PRODUCT],
    ["price_other_product", "prod_other"],
  ]);
  /** Runs as each request arrives, before Stripe answers it: to change Stripe meanwhile. */
  arriving: ((c: StripeCall) => void) | undefined;
  private readonly keys = new Map<
    string,
    { readonly params: string; readonly at: number; readonly answer: Answer }
  >();
  private readonly inFlight = new Set<string>();
  private rules: Array<Rule> = [];
  private n = 0;
  private seq = 0;

  /** `fault` for the next `times` requests `when` matches. */
  fail(when: (c: StripeCall) => boolean, fault: Fault, times = 1) {
    this.rules.push({ when, fault, left: times });
    return this;
  }

  /** Stripe prunes the keys older than `ms` at `nowMs`, as it may once they are a day old. */
  forgetKeys(ms: number, nowMs: number) {
    for (const [k, v] of this.keys) if (nowMs - v.at >= ms) this.keys.delete(k);
  }

  /** A subscription of the account, as another flow made it. */
  addSubscription(s: Partial<Sub> & { readonly id: string }) {
    const seq = ++this.seq;
    const sub: Sub = {
      customer: "cus_ws1",
      item: `si_${s.id}`,
      price: PRICE,
      quantity: 1,
      status: "active",
      trialEnd: null,
      metadata: {},
      created: 1_700_000_000 + seq,
      ...s,
      seq,
    };
    if (!this.customers.has(sub.customer)) this.customers.set(sub.customer, {});
    this.subscriptions.set(sub.id, sub);
    return sub;
  }

  /** A session of the customer's, as another flow made it, at `nowMs`. */
  addSession(
    customer: string,
    status: Session["status"],
    nowMs: number,
    form = new URLSearchParams(),
  ) {
    const id = `cs_${++this.n}`;
    const s: Session = {
      id,
      url: `https://checkout.stripe.com/c/pay/${id}`,
      status,
      form,
      customer,
      createdAt: nowMs,
      seq: ++this.seq,
      subscription: null,
    };
    this.sessions.set(id, s);
    return s;
  }

  /** The customer completes a checkout session: its subscription is made as Checkout makes it. */
  complete(id: string, nowMs: number) {
    const s = this.sessions.get(id);
    if (s === undefined || this.statusOf(s, nowMs) !== "open") {
      throw new Error(`no open session ${id}`);
    }
    const n = ++this.n;
    const trial = s.form.get("subscription_data[trial_period_days]");
    const sub = this.addSubscription({
      id: `sub_${n}`,
      customer: s.customer ?? `cus_${n}`,
      price: s.form.get("line_items[0][price]") ?? "",
      quantity: Number(s.form.get("line_items[0][quantity]")),
      status: trial === null ? "active" : "trialing",
      trialEnd: trial === null ? null : Math.floor(nowMs / 1000) + Number(trial) * 86_400,
      metadata: metadataOf(s.form, "subscription_data[metadata]"),
      created: Math.floor(nowMs / 1000),
    });
    s.status = "complete";
    s.subscription = sub.id;
    return sub;
  }

  /** The open sessions: more than one for a workspace is a second charge waiting to happen. */
  open(nowMs: number) {
    return [...this.sessions.values()].filter((s) => this.statusOf(s, nowMs) === "open");
  }

  /** The subscriptions that bill: more than one for a customer is a double charge. */
  billing(customer?: string) {
    return [...this.subscriptions.values()].filter(
      (s) =>
        (customer === undefined || s.customer === customer) &&
        !["canceled", "incomplete_expired"].includes(s.status),
    );
  }

  /** An event, signed as Stripe signs it at `nowSecs`, with the body's bytes. */
  event(payload: unknown, nowSecs: number, secret = WEBHOOK_SECRET) {
    return this.signed(JSON.stringify(payload), nowSecs, secret);
  }

  /** `body` as it is, signed. */
  signed(body: string, nowSecs: number, secret = WEBHOOK_SECRET) {
    const v1 = createHmac("sha256", secret).update(`${nowSecs}.`).update(body).digest("hex");
    return { body, signature: `t=${nowSecs},v1=${v1}` };
  }

  private statusOf(s: Session, nowMs: number) {
    if (s.status === "open" && nowMs >= s.createdAt + DAY_MS) s.status = "expired";
    return s.status;
  }

  private subJson(s: Sub) {
    return {
      id: s.id,
      object: "subscription",
      customer: s.customer,
      status: s.status,
      created: s.created,
      items: {
        object: "list",
        data: [
          {
            id: s.item,
            object: "subscription_item",
            quantity: s.quantity,
            price: { id: s.price, object: "price", product: this.productOf(s.price) },
          },
        ],
      },
      trial_end: s.trialEnd,
      metadata: s.metadata,
    };
  }

  private sessionJson(s: Session, nowMs: number) {
    return {
      id: s.id,
      object: "checkout.session",
      url: this.statusOf(s, nowMs) === "open" ? s.url : null,
      status: s.status,
      customer: s.customer,
      created: Math.floor(s.createdAt / 1000),
      metadata: metadataOf(s.form, "metadata"),
      subscription: s.subscription,
    };
  }

  private productOf(price: string) {
    return this.prices.get(price) ?? `prod_of_${price}`;
  }

  /**
   * A page of `all`, newest first, as Stripe pages a list (`docs.stripe.com/api/pagination`):
   * `limit` 1 to 100, by default 10, else 400; after `starting_after`; `has_more` true while any
   * is left past the page.
   */
  private page<T extends { readonly id: string }>(
    all: Array<T>,
    q: URLSearchParams,
    json: (t: T) => unknown,
  ): Answer {
    const raw = q.get("limit");
    const limit = raw === null ? 10 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return error(400, "Invalid limit: must be between 1 and 100");
    }
    const after = q.get("starting_after");
    const from = after === null ? 0 : all.findIndex((x) => x.id === after) + 1;
    if (after !== null && from === 0) return error(400, `No such object: '${after}'`);
    const rest = all.slice(from);
    return [
      200,
      { object: "list", data: rest.slice(0, limit).map(json), has_more: rest.length > limit },
    ];
  }

  /** What Stripe does with a request that reached an endpoint: `executed` false saves nothing. */
  private execute(c: StripeCall, nowMs: number): { answer: Answer; executed: boolean } {
    const form = new URLSearchParams(c.body);
    const done = (answer: Answer) => ({ answer, executed: true });
    const invalid = (answer: Answer) => ({ answer, executed: false });
    const session = /^\/v1\/checkout\/sessions\/([^/]+)(\/expire)?$/.exec(c.path);
    const subscription = /^\/v1\/subscriptions\/([^/]+)$/.exec(c.path);
    if (c.method === "POST" && c.path === "/v1/customers") {
      const id = `cus_${++this.n}`;
      this.customers.set(id, metadataOf(form, "metadata"));
      return done([200, { id, object: "customer", metadata: this.customers.get(id) }]);
    }
    if (c.method === "GET" && c.path === "/v1/subscriptions") {
      const customer = c.query.get("customer");
      const status = c.query.get("status");
      const all = [...this.subscriptions.values()]
        .filter((s) => customer === null || s.customer === customer)
        .filter((s) =>
          status === "all" ? true : status === null ? s.status !== "canceled" : s.status === status,
        )
        .sort((a, b) => b.seq - a.seq);
      const answer = this.page(all, c.query, (s) => this.subJson(s));
      return answer[0] === 200 ? done(answer) : invalid(answer);
    }
    if (c.method === "GET" && c.path === "/v1/checkout/sessions") {
      const customer = c.query.get("customer");
      const status = c.query.get("status");
      const all = [...this.sessions.values()]
        .filter((s) => customer === null || s.customer === customer)
        .filter((s) => status === null || this.statusOf(s, nowMs) === status)
        .sort((a, b) => b.seq - a.seq);
      const answer = this.page(all, c.query, (s) => this.sessionJson(s, nowMs));
      return answer[0] === 200 ? done(answer) : invalid(answer);
    }
    const price = /^\/v1\/prices\/([^/]+)$/.exec(c.path);
    if (c.method === "GET" && price !== null) {
      const id = decodeURIComponent(price[1] as string);
      if (!this.prices.has(id)) return invalid(error(404, `No such price: '${id}'`));
      return done([200, { id, object: "price", product: this.productOf(id) }]);
    }
    if (c.method === "POST" && c.path === "/v1/checkout/sessions") {
      if (form.get("mode") !== "subscription") return invalid(error(400, "Missing mode"));
      const price = form.get("line_items[0][price]");
      if (price === null || !this.prices.has(price)) {
        return invalid(error(400, `No such price: '${price}'`));
      }
      const customer = form.get("customer");
      if (customer !== null && !this.customers.has(customer)) {
        return invalid(error(400, `No such customer: '${customer}'`));
      }
      const id = `cs_${++this.n}`;
      const s: Session = {
        id,
        url: `https://checkout.stripe.com/c/pay/${id}`,
        status: "open",
        form,
        customer,
        createdAt: nowMs,
        seq: ++this.seq,
        subscription: null,
      };
      this.sessions.set(id, s);
      return done([200, this.sessionJson(s, nowMs)]);
    }
    if (session !== null) {
      const s = this.sessions.get(decodeURIComponent(session[1] as string));
      if (s === undefined) return invalid(error(404, `No such checkout.session: '${session[1]}'`));
      if (c.method === "GET" && session[2] === undefined) {
        return done([200, this.sessionJson(s, nowMs)]);
      }
      if (c.method === "POST" && session[2] !== undefined) {
        if (this.statusOf(s, nowMs) !== "open") {
          return done(error(400, "Only Checkout Sessions with a status of `open` can be expired."));
        }
        s.status = "expired";
        return done([200, this.sessionJson(s, nowMs)]);
      }
    }
    if (c.method === "POST" && c.path === "/v1/billing_portal/sessions") {
      const customer = form.get("customer");
      if (customer === null || !this.customers.has(customer)) {
        return invalid(error(400, `No such customer: '${customer}'`));
      }
      this.portals++;
      return done([
        200,
        { id: `bps_${++this.n}`, url: `https://billing.stripe.com/p/session/${this.n}` },
      ]);
    }
    if (subscription !== null) {
      const s = this.subscriptions.get(decodeURIComponent(subscription[1] as string));
      if (s === undefined) return invalid(error(404, `No such subscription: '${subscription[1]}'`));
      if (c.method === "GET") return done([200, this.subJson(s)]);
      if (s.status === "canceled") {
        return done(
          error(
            400,
            "A canceled subscription can only update its cancellation_details and metadata.",
          ),
        );
      }
      if (form.get("items[0][id]") !== s.item) {
        return invalid(error(400, "No such subscription item"));
      }
      const to = Number(form.get("items[0][quantity]"));
      if (
        form.get("proration_behavior") === "create_prorations" &&
        to !== s.quantity &&
        s.status !== "trialing"
      ) {
        this.prorations.push({ sub: s.id, from: s.quantity, to });
      }
      s.quantity = to;
      return done([200, this.subJson(s)]);
    }
    return invalid(error(404, `Unrecognized request URL (${c.method}: ${c.path})`));
  }

  /** Stripe's front door and idempotency layer: a saved answer, a 409, or the endpoint's. */
  private before(
    c: StripeCall,
    nowMs: number,
  ): { readonly answer: Answer; readonly replayed: boolean } | undefined {
    if (c.headers.authorization !== `Bearer ${KEY}`) {
      return { answer: error(401, "Invalid API Key provided: sk_****"), replayed: false };
    }
    const key = c.method === "POST" ? c.headers["idempotency-key"] : undefined;
    if (key === undefined) return undefined;
    if (this.inFlight.has(key)) {
      return {
        answer: error(
          409,
          "There is currently another in-progress request using this Idempotent Key.",
          "idempotency_error",
        ),
        replayed: false,
      };
    }
    const saved = this.keys.get(key);
    if (saved === undefined) return undefined;
    if (saved.params !== `${c.path} ${c.body}`) {
      return {
        answer: error(
          400,
          "Keys for idempotent requests can only be used with the same parameters they were first used with.",
          "idempotency_error",
        ),
        replayed: false,
      };
    }
    void nowMs;
    // `Idempotent-Replayed: true` marks an answer replayed (`docs.stripe.com/error-low-level`).
    return { answer: saved.answer, replayed: true };
  }

  private save(c: StripeCall, nowMs: number, answer: Answer) {
    const key = c.method === "POST" ? c.headers["idempotency-key"] : undefined;
    if (key !== undefined) this.keys.set(key, { params: `${c.path} ${c.body}`, at: nowMs, answer });
  }

  /** The client the Stripe layer sends through. */
  readonly client = HttpClient.make((request) => this.respond(request));

  private respond(request: HttpClientRequest.HttpClientRequest) {
    const self = this;
    return Effect.gen(function* () {
      const nowMs = yield* Clock.currentTimeMillis;
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
      const url = new URL(request.url);
      const body =
        request.body._tag === "Uint8Array"
          ? new TextDecoder().decode(request.body.body)
          : request.body._tag === "Raw"
            ? String(request.body.body)
            : "";
      const call: StripeCall = {
        method: request.method,
        path: url.pathname,
        query: url.searchParams,
        headers: { ...request.headers },
        body,
        redirect: Option.getOrUndefined(Option.map(init, (i) => i.redirect)),
      };
      self.calls.push(call);
      self.arriving?.(call);
      const rule = self.rules.find((r) => r.left > 0 && r.when(call));
      if (rule !== undefined) rule.left--;
      const fault = rule?.fault;
      const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify(value), {
            status,
            headers: { "content-type": "application/json", ...headers },
          }),
        );
      if (fault?.kind === "hang") return yield* Effect.never;
      if (fault?.kind === "answer") return json(fault.status, fault.body);
      if (fault?.kind === "cut" && !fault.applied) return yield* Effect.die("the Worker was cut");
      if (fault?.kind === "redirect") {
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ url: fault.location }), {
            status: fault.status,
            headers: { location: fault.location, "content-type": "application/json" },
          }),
        );
      }
      if (fault?.kind === "outage") {
        const headers: Record<string, string> = {};
        if (fault.shouldRetry !== undefined) headers["stripe-should-retry"] = fault.shouldRetry;
        return json(
          fault.status,
          error(fault.status, fault.message ?? "Stripe is having trouble", fault.type)[1],
          headers,
        );
      }
      const early = self.before(call, nowMs);
      if (early !== undefined) {
        const [status, body] = early.answer;
        return json(status, body, {
          ...(status === 409 && !early.replayed ? { "stripe-should-retry": "true" } : {}),
          ...(early.replayed ? { "idempotent-replayed": "true" } : {}),
        });
      }
      const key = call.method === "POST" ? call.headers["idempotency-key"] : undefined;
      if (fault?.kind === "failsSaved") {
        const failed = error(500, "An unknown error occurred", "api_error");
        self.save(call, nowMs, failed);
        return json(failed[0], failed[1]);
      }
      if (fault?.kind === "slow") {
        if (key !== undefined) self.inFlight.add(key);
        yield* Effect.sleep(fault.ms).pipe(
          Effect.ensuring(Effect.sync(() => key !== undefined && self.inFlight.delete(key))),
        );
      }
      let out = self.execute(call, yield* Clock.currentTimeMillis);
      if (fault?.kind === "failsExecuted" && out.executed) {
        // The endpoint ran and then failed: Stripe keeps the 500 under the key.
        out = { answer: error(500, "An unknown error occurred", "api_error"), executed: true };
      }
      if (out.executed) self.save(call, nowMs, out.answer);
      if (fault?.kind === "cut") return yield* Effect.die("the Worker was cut");
      if (fault?.kind === "lose") {
        return yield* Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              description: "connection reset",
            }),
          }),
        );
      }
      if (fault?.kind === "garble") {
        return HttpClientResponse.fromWeb(request, new Response("<html>", { status: 200 }));
      }
      return json(out.answer[0], out.answer[1]);
    });
  }

  /** `Stripe.layer` over this fake. */
  readonly layer = (config: StripeConfig = CONFIG): Layer.Layer<Stripe> =>
    Stripe.layer(config).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, this.client)));
}
