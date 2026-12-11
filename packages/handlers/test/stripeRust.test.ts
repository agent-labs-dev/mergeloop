// Property 1 and 2 of `src/Stripe.ts`, against the Rust's own client: every case of
// `fixtures/stripe/expected.jsonl`, which `crates/billing/src/stripe.rs` sent to a socket and
// answered, sent by the port to a client that answers the same: the same method, path, body's
// bytes and headers, and the same result, or failure in the same words.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import { withBudget } from "../src/index.ts";
import { make } from "../src/Stripe.ts";
import { API, parseValue, readSubscription, Unread, verifySignature } from "../src/StripeWire.ts";
import { type Case, PRICE, SECRET_KEY, WEBHOOK_SECRET } from "./fixtures/stripe/cases.ts";
import { stripe } from "./fixtures/stripe/extract.ts";
import { digest } from "./fixtures/stripe/inputs.ts";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const HERE = "packages/handlers/test/fixtures/stripe/";
const read = (f: string) => readFileSync(`${ROOT}${f}`, "utf8");

interface Recorded extends Case {
  readonly rust: {
    readonly requests: ReadonlyArray<{
      readonly method: string;
      readonly path: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      readonly body: string;
    }>;
    readonly result: { readonly ok?: unknown; readonly err?: string };
  };
}

/** The recording, its integers kept as text where JavaScript would round them. */
const recorded: ReadonlyArray<Recorded> = read(`${HERE}expected.jsonl`)
  .trim()
  .split("\n")
  .map(
    (l) =>
      JSON.parse(l, (_k, v, ctx?: { source?: string }) =>
        typeof v === "number" && !Number.isSafeInteger(v) && ctx?.source !== undefined
          ? BigInt(ctx.source)
          : v,
      ) as Recorded,
  );

/** What a request carried, as the socket saw it: the headers the Rust sets, by name. */
const COMPARED = ["authorization", "content-type", "accept"] as const;

const run = (c: Recorded) => {
  const seen: Array<{
    method: string;
    path: string;
    headers: Record<string, string>;
    body: string;
  }> = [];
  const answer = c.answer as { status: number; body: string };
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      // Added: MergeLoop's product, asked once of the configured price. Not the Rust's, and not
      // compared: only the Rust's own calls are.
      if (url.pathname.startsWith("/v1/prices/")) {
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ id: "price", product: "prod_fixture" }), { status: 200 }),
        );
      }
      const body =
        request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
      seen.push({
        method: request.method,
        path: url.pathname,
        headers: { ...request.headers },
        body,
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(answer.body, {
          status: answer.status,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
  const api = make(
    {
      secretKey: Redacted.make(SECRET_KEY),
      webhookSecret: Redacted.make(c.webhook_secret ?? WEBHOOK_SECRET),
      price: c.price ?? PRICE,
    },
    client,
  );
  // biome-ignore lint/suspicious/noExplicitAny: a case's arguments, as the Rust program reads them.
  const a = c.args as any;
  const call = (): Effect.Effect<unknown, { readonly message: string }> => {
    switch (c.call) {
      case "checkout":
        return Effect.map(
          api.createCheckout(
            api.checkoutForm({
              installationId: a.installation_id,
              customer: a.customer ?? undefined,
              seats: a.seats,
              trialDays: a.trial_days ?? undefined,
              successUrl: a.success_url,
              cancelUrl: a.cancel_url,
            }),
            "key",
          ),
          (r) => r.url,
        );
      case "portal":
        return api.portal(a.customer, a.return_url);
      case "subscription":
        return api.subscription(a.id);
      case "set_seats":
        return Effect.as(api.setSeats(a.subscription, a.seats), null);
      default:
        return Effect.die(c.call);
    }
  };
  // One request of the Rust's: it sends each call once, and the port's retries are its own (4).
  // A subscription's first asks MergeLoop's product too.
  const limit = c.call === "subscription" ? 2 : 1;
  return Effect.map(Effect.result(call().pipe(withBudget(limit, 60_000))), (r) => ({ r, seen }));
};

/** JSON, a bigint as its digits. */
const show = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));

const calls = recorded.filter((c) => c.call !== "verify");

describe("the port sends what the Rust's client sends", () => {
  it.effect("each call's method, path, form's bytes and headers", () =>
    Effect.gen(function* () {
      const differ: Array<string> = [];
      for (const c of calls) {
        const { seen } = yield* run(c);
        const rust = c.rust.requests;
        if (seen.length !== 1 || rust.length !== 1) {
          differ.push(`${c.name}: ${seen.length} requests, the Rust ${rust.length}`);
          continue;
        }
        const ours = seen[0];
        const theirs = rust[0] as NonNullable<(typeof rust)[0]>;
        const rustHeaders = Object.fromEntries(theirs.headers);
        const same =
          ours?.method === theirs.method &&
          ours.path === theirs.path &&
          ours.body === theirs.body &&
          COMPARED.every((h) => ours.headers[h] === rustHeaders[h]);
        if (!same) differ.push(`${c.name}: ${JSON.stringify(ours)} / ${JSON.stringify(theirs)}`);
        // Added: a key on every POST, none on a GET.
        if ((ours?.method === "POST") !== (ours?.headers["idempotency-key"] !== undefined)) {
          differ.push(`${c.name}: idempotency key ${ours?.headers["idempotency-key"]}`);
        }
      }
      expect(differ).toEqual([]);
      expect(calls.length).toBeGreaterThan(130);
    }),
  );

  it.effect("each call's result, or its failure in the Rust's words", () =>
    Effect.gen(function* () {
      const differ: Array<string> = [];
      for (const c of calls) {
        const { r } = yield* run(c);
        const rust = c.rust.result;
        if (rust.err !== undefined) {
          const ours = Result.isFailure(r) ? r.failure.message : `ok ${JSON.stringify(r.success)}`;
          // Past `not JSON: … for url (…)` the Rust's message is serde_json's: not ours to give.
          const theirs = rust.err.replace("http://127.0.0.1:47171", API);
          const ok = theirs.includes(": not JSON: ")
            ? theirs.startsWith(`${ours}: `)
            : theirs === ours;
          if (!ok) differ.push(`${c.name}: ${ours} / ${rust.err}`);
        } else if (c.call === "subscription") {
          // The store's shape is checked below; here, as Stripe's answer reads.
          if (Result.isFailure(r)) differ.push(`${c.name}: failed ${r.failure.message}`);
        } else {
          const ours = Result.isSuccess(r)
            ? r.success
            : `failed ${(r as { failure: { message: string } }).failure.message}`;
          if (JSON.stringify(ours) !== JSON.stringify(rust.ok))
            differ.push(`${c.name}: ${JSON.stringify(ours)}`);
        }
      }
      expect(differ).toEqual([]);
    }),
  );

  it("reads a subscription out of Stripe's answer as the Rust reads it, integers whole", () => {
    const differ: Array<string> = [];
    let compared = 0;
    for (const c of calls.filter(
      (x) => x.call === "subscription" && x.rust.result.ok !== undefined,
    )) {
      const got = readSubscription(parseValue((c.answer as { body: string }).body) ?? null);
      if (got instanceof Unread) {
        differ.push(`${c.name}: ${got.message}`);
        continue;
      }
      const want = c.rust.result.ok as {
        subscription: Record<string, unknown>;
        installation_id: number | bigint | null;
      };
      const big = (v: unknown) => (v === null || v === undefined ? undefined : BigInt(v as number));
      const ours = {
        ...want.subscription,
        customer: got.customer,
        id: got.id,
        item: got.item,
        status: got.status,
        quantity: got.quantity,
      };
      if (
        show(ours) !== show(want.subscription) ||
        got.trialEnd !== big(want.subscription.trial_end) ||
        got.installationId !== big(want.installation_id)
      ) {
        differ.push(
          `${c.name}: ${String(got.trialEnd)} ${String(got.installationId)} ${got.quantity}`,
        );
      }
      compared++;
    }
    expect(differ).toEqual([]);
    expect(compared).toBeGreaterThan(40);
  });
});

describe("the webhook's signature is the Rust's `verify`", () => {
  it.effect("on every header the Rust was asked about", () =>
    Effect.gen(function* () {
      const differ: Array<string> = [];
      let compared = 0;
      for (const c of recorded.filter((x) => x.call === "verify")) {
        // Not reachable: an empty secret is no binding (`stripeConfig`), and WebCrypto takes no
        // empty HMAC key.
        if (c.webhook_secret === "") continue;
        const a = c.args as { header: string; body_hex: string; now: number | bigint };
        const ours = yield* Effect.promise(() =>
          verifySignature(
            c.webhook_secret ?? WEBHOOK_SECRET,
            a.header,
            new Uint8Array(Buffer.from(a.body_hex, "hex")),
            BigInt(a.now),
          ),
        );
        if (ours !== c.rust.result.ok) differ.push(`${c.name}: ${ours}`);
        compared++;
      }
      expect(differ).toEqual([]);
      expect(compared).toBeGreaterThan(40);
    }),
  );
});

describe("the Rust program", () => {
  it("copies the Rust's client as it is now", () => {
    // Else run `fixtures/stripe/regenerate.sh`.
    expect(stripe()).toBe(read(`${HERE}src/stripe.rs`));
  });

  it("ran on every input it says it ran on", () => {
    expect(digest()).toBe(read(`${HERE}inputs.sha256`));
  });

  it("runs on the workspace's reqwest and form encoder", () => {
    const versions = (lock: string) =>
      new Map(
        [...lock.matchAll(/^name = "([^"]+)"\nversion = "([^"]+)"/gm)].map((m) => [m[1], m[2]]),
      );
    const fixture = versions(read(`${HERE}Cargo.lock`));
    const workspace = versions(read("Cargo.lock"));
    for (const name of [
      "reqwest",
      "serde_urlencoded",
      "form_urlencoded",
      "serde_json",
      "hmac",
      "http",
    ]) {
      expect([name, fixture.get(name)]).toEqual([name, workspace.get(name)]);
    }
    for (const [name, version] of fixture) {
      if (workspace.has(name)) expect(version, name).toBe(workspace.get(name));
    }
  });
});
