// Sending one call to Stripe from a Worker, on Effect's `HttpClient` (fetch there, a fake in
// tests): the Rust's request (`StripeWire`), plus an `Idempotency-Key` on every POST, within the
// request's budget of calls and its deadline on the monotonic clock.
//
// A call is retried, with the same key, when Stripe did not say no: no answer (a transport
// failure, or no answer within the attempt's time), a 5xx, a 429, a 409 (a request of the same
// key still running), or `Stripe-Should-Retry: true`; never on `Stripe-Should-Retry: false`, nor
// another 4xx, which is Stripe's answer to the request itself. A 2xx whose body is no JSON is
// retried too: Stripe's answer was lost on the way, and the key gives the same answer again.
// Each failure says which it was: `StripeFailed.down` is Stripe unreachable or failing, not
// refusing. Redirects are not followed: Stripe's API sends none, and the key goes nowhere else.
//
// The secret key is read out of its `Redacted` only into the `Authorization` header, which
// Effect's headers redact wherever they are shown; no log line, span or failure carries a header
// or the request's body, and a failure's message has the key, and the webhook secret, struck out
// wherever Stripe's own words might echo them.
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { FetchHttpClient, type HttpClient, HttpClientRequest } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { StripeFailed } from "./StripeErrors.ts";
import {
  API,
  asStr,
  at,
  encodeForm,
  type Form,
  notJsonMessage,
  parseValue,
  refusalMessage,
  type Value,
} from "./StripeWire.ts";

/** How many times a call goes out before its failure counts: the first, and two more. */
export const ATTEMPTS = 3;
/** The wait before the second attempt; doubled before the third. */
export const FIRST_BACKOFF_MS = 500;
/** The longest one attempt waits for Stripe's whole answer. */
export const ATTEMPT_MS = 10_000;

/**
 * A request's allowance of calls to Stripe: `limit` requests at most (every attempt counts), and
 * none started past `deadlineNanos` on the monotonic clock. Provided per route by `withBudget`;
 * outside one, a call has none and fails before it sends.
 */
export interface Budget {
  sent: number;
  readonly limit: number;
  readonly deadlineNanos: bigint;
}

export const StripeBudget = Context.Reference<Budget | undefined>(
  "@mergeloop/handlers/StripeBudget",
  {
    defaultValue: () => undefined,
  },
);

/** `self`, within `limit` requests to Stripe and `ms` from now, on the monotonic clock. */
export const withBudget =
  (limit: number, ms: number) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(
      Clock.clockWith((c) => c.monotonicTimeNanos),
      (now) =>
        Effect.provideService(self, StripeBudget, {
          sent: 0,
          limit,
          deadlineNanos: now + BigInt(ms) * 1_000_000n,
        }),
    );

/** What is left of the request's budget: requests, and milliseconds on the monotonic clock. */
export const budgetLeft = Effect.gen(function* () {
  const b = yield* Effect.service(StripeBudget);
  if (b === undefined) return { calls: 0, ms: 0 };
  const now = yield* Clock.clockWith((c) => c.monotonicTimeNanos);
  return { calls: b.limit - b.sent, ms: Number((b.deadlineNanos - now) / 1_000_000n) };
});

/** The requests a budget allowed so far, for tests and logs. */
export const budgetSpent = Effect.map(Effect.service(StripeBudget), (b) => b?.sent ?? 0);

/** One call to Stripe. */
export interface Call {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly form?: Form;
  /** Sent on a POST, the same on every attempt: Stripe answers a repeat as it answered the first. */
  readonly idempotencyKey?: string;
}

export interface Secrets {
  readonly secretKey: Redacted.Redacted<string>;
  readonly webhookSecret: Redacted.Redacted<string>;
}

/** `text`, with each secret struck out. */
export const scrub = (secrets: Secrets, text: string): string => {
  let out = text;
  for (const s of [secrets.secretKey, secrets.webhookSecret]) {
    const v = Redacted.value(s);
    if (v.length > 0) out = out.split(v).join("[REDACTED]");
  }
  return out;
};

/** What one attempt came to. */
type Attempt =
  | { readonly kind: "ok"; readonly body: Value }
  | {
      readonly kind: "failed";
      readonly retry: boolean;
      readonly down: boolean;
      readonly message: string;
      readonly status?: number;
      readonly type?: string;
      readonly replayed?: boolean;
    };

/** The request of `call`, as the Rust's `post` and `get` build it, with its key. */
const request = (secrets: Secrets, call: Call) => {
  let req = HttpClientRequest.make(call.method)(`${API}${call.path}`).pipe(
    HttpClientRequest.bearerToken(secrets.secretKey),
    HttpClientRequest.setHeader("accept", "*/*"),
  );
  if (call.idempotencyKey !== undefined) {
    req = HttpClientRequest.setHeader(req, "idempotency-key", call.idempotencyKey);
  }
  if (call.form !== undefined) {
    req = HttpClientRequest.bodyText(
      req,
      encodeForm(call.form),
      "application/x-www-form-urlencoded",
    );
  }
  return req;
};

/** A call's path as messages and logs name it: without its query, as the Rust's calls have none. */
const pathOf = (call: Call) => call.path.split("?")[0] ?? call.path;

/** Stripe's `error.type`, if it gave one. */
const typeOf = (body: Value): { readonly type?: string } => {
  const type = asStr(at(body, "error", "type"));
  return type === undefined ? {} : { type };
};

/** Whether a status is Stripe failing or busy, not refusing the request. */
const failing = (status: number) => status === 409 || status === 429 || status >= 500;

/** Whether to send again: as `Stripe-Should-Retry` says, else whether Stripe was failing. */
const again = (down: boolean, shouldRetry: string | undefined) =>
  shouldRetry === "true" ? true : shouldRetry === "false" ? false : down;

const attempt = (client: HttpClient.HttpClient, secrets: Secrets, call: Call, timeoutMs: number) =>
  Effect.gen(function* () {
    const sent = yield* client.execute(request(secrets, call)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.flatMap((res) => Effect.map(res.text, (text) => ({ res, text }))),
      Effect.timeout(Duration.millis(timeoutMs)),
      Effect.result,
    );
    if (Result.isFailure(sent)) {
      return {
        kind: "failed",
        retry: true,
        down: true,
        message: `${call.method} ${pathOf(call)}: Stripe did not answer`,
      } satisfies Attempt as Attempt;
    }
    const { res, text } = sent.success;
    const body = parseValue(text);
    const ok = res.status >= 200 && res.status < 300;
    if (ok && body !== undefined) return { kind: "ok", body } satisfies Attempt as Attempt;
    const header = res.headers["stripe-should-retry"];
    // A redirect is Stripe failing to answer: its API sends none, and none is followed.
    const redirect = res.status >= 300 && res.status < 400;
    const down = ok || redirect || failing(res.status) || header === "true";
    return {
      kind: "failed",
      retry: again(down, header),
      down,
      status: res.status,
      ...(body === undefined ? {} : typeOf(body)),
      ...(res.headers["idempotent-replayed"] === "true" ? { replayed: true } : {}),
      message:
        body === undefined
          ? notJsonMessage(pathOf(call))
          : refusalMessage(pathOf(call), res.status, body),
    } satisfies Attempt as Attempt;
  });

/**
 * `call`'s answer, as the Rust's `json` reads it: the body of a 2xx, else `StripeFailed` with the
 * Rust's words for the last attempt. Retried as the header says, within the budget.
 */
export const send = (
  client: HttpClient.HttpClient,
  secrets: Secrets,
  call: Call,
): Effect.Effect<Value, StripeFailed> =>
  Effect.gen(function* () {
    const budget = yield* Effect.service(StripeBudget);
    const fail = (
      message: string,
      down: boolean,
      more: Pick<StripeFailed, "status" | "type" | "replayed" | "spent"> = {},
    ) =>
      new StripeFailed({
        message: scrub(secrets, message),
        down,
        ...Object.fromEntries(Object.entries(more).filter(([, v]) => v !== undefined)),
      });
    if (budget === undefined)
      return yield* fail(`${call.method} ${pathOf(call)}: no budget for Stripe`, true, {
        spent: true,
      });
    let backoffMs = FIRST_BACKOFF_MS;
    for (let n = 1; ; n++) {
      const left = Number(
        (budget.deadlineNanos - (yield* Clock.clockWith((c) => c.monotonicTimeNanos))) / 1_000_000n,
      );
      if (budget.sent >= budget.limit || left <= 0) {
        return yield* fail(
          `${call.method} ${pathOf(call)}: out of time or calls for Stripe`,
          true,
          {
            spent: n === 1,
          },
        );
      }
      budget.sent++;
      const a = yield* attempt(client, secrets, call, Math.min(ATTEMPT_MS, left));
      if (a.kind === "ok") return a.body;
      const after = Number(
        (budget.deadlineNanos - (yield* Clock.clockWith((c) => c.monotonicTimeNanos))) / 1_000_000n,
      );
      if (!a.retry || n >= ATTEMPTS || budget.sent >= budget.limit || after <= backoffMs) {
        return yield* fail(a.message, a.down, {
          status: a.status,
          type: a.type,
          replayed: a.replayed,
        });
      }
      yield* Effect.logWarning("Stripe call failed, retrying").pipe(
        Effect.annotateLogs({ path: pathOf(call), attempt: n, waitMs: backoffMs }),
      );
      yield* Effect.sleep(Duration.millis(backoffMs));
      backoffMs *= 2;
    }
  });
