// The cases the Rust's Stripe client is run on, one JSON object a line: `node cases.ts`. Each
// call's arguments, and how the socket answers it, cover what the port reads and sends: every
// form field and its encoding, each status Stripe may answer and what the Rust's message makes of
// it, each field of a subscription read loosely, and the signature header parsed every way it
// can be. The secrets are the fixture's: nothing here is a real key.
import { createHmac } from "node:crypto";

export const SECRET_KEY = "sk_test_fixture";
export const WEBHOOK_SECRET = "whsec_fixture";
export const PRICE = "price_fixture";

type Answer = { readonly status: number; readonly body: string } | "close";

export interface Case {
  readonly name: string;
  readonly call: "checkout" | "portal" | "subscription" | "set_seats" | "verify";
  readonly args: Record<string, unknown>;
  readonly answer?: Answer;
  readonly price?: string;
  readonly webhook_secret?: string;
}

const ok = (body: unknown): Answer => ({ status: 200, body: JSON.stringify(body) });
const err = (status: number, message?: string): Answer => ({
  status,
  body: JSON.stringify({
    error:
      message === undefined ? { type: "api_error" } : { message, type: "invalid_request_error" },
  }),
});

/** Every answer a call that reads `url` may get, by name. */
const SESSION_ANSWERS: ReadonlyArray<readonly [string, Answer]> = [
  ["ok", ok({ id: "cs_1", url: "https://checkout.stripe.com/c/pay/cs_1#x" })],
  ["no url", ok({ id: "cs_1" })],
  ["null url", ok({ id: "cs_1", url: null })],
  ["numeric url", ok({ id: "cs_1", url: 5 })],
  ["empty object", ok({})],
  ["200 not JSON", { status: 200, body: "<html>ok</html>" }],
  ["201", { status: 201, body: JSON.stringify({ url: "https://checkout.stripe.com/c/2" }) }],
  ["400", err(400, "No such price: 'price_fixture'")],
  ["400 no message", err(400)],
  ["400 message not a string", { status: 400, body: '{"error":{"message":7}}' }],
  ["401", err(401, "Invalid API Key provided: sk_test_****ture")],
  ["402", err(402, "Your card was declined.")],
  ["403", err(403, "The provided key does not have the required permissions")],
  ["404", err(404, "No such customer: 'cus_gone'")],
  ["409", err(409, "Keys for idempotent requests can only be used with the same parameters")],
  ["429", err(429, "Too many requests")],
  ["500", err(500, "An unknown error occurred")],
  ["502 not JSON", { status: 502, body: "<html>bad gateway</html>" }],
  ["503", err(503, "Service unavailable")],
  ["504 empty", { status: 504, body: "" }],
  ["499 unknown", err(499, "odd")],
  ["529 unknown", err(529, "overloaded")],
  ["message with quotes and unicode", err(400, 'A "quoted" value — ünïcode\nand a line')],
];

const SUB = {
  id: "sub_1",
  customer: "cus_1",
  status: "active",
  items: { data: [{ id: "si_1", quantity: 3 }] },
  trial_end: null,
  metadata: { installation_id: "42" },
};

const withSub = (patch: Record<string, unknown>) => ok({ ...SUB, ...patch });
const withItem = (item: Record<string, unknown>) => withSub({ items: { data: [item] } });

/** What a subscription may be, and what the Rust reads out of it. */
const SUBSCRIPTION_ANSWERS: ReadonlyArray<readonly [string, Answer]> = [
  ["whole", ok(SUB)],
  ["trialing", withSub({ status: "trialing", trial_end: 1_800_000_000 })],
  ["trial_end float", withSub({ trial_end: 1.5 })],
  ["trial_end negative", withSub({ trial_end: -5 })],
  ["trial_end as string", withSub({ trial_end: "1800000000" })],
  [
    "trial_end max i64",
    {
      status: 200,
      body: JSON.stringify(SUB).replace('"trial_end":null', '"trial_end":9223372036854775807'),
    },
  ],
  [
    "trial_end past i64",
    {
      status: 200,
      body: JSON.stringify(SUB).replace('"trial_end":null', '"trial_end":9223372036854775808'),
    },
  ],
  [
    "trial_end -0",
    { status: 200, body: JSON.stringify(SUB).replace('"trial_end":null', '"trial_end":-0') },
  ],
  [
    "trial_end 1.0",
    {
      status: 200,
      body: JSON.stringify(SUB).replace('"trial_end":null', '"trial_end":1800000000.0'),
    },
  ],
  [
    "trial_end 1e9",
    { status: 200, body: JSON.stringify(SUB).replace('"trial_end":null', '"trial_end":1e9') },
  ],
  ["trial_end absent", ok({ ...SUB, trial_end: undefined })],
  ["quantity absent", withItem({ id: "si_1" })],
  ["quantity null", withItem({ id: "si_1", quantity: null })],
  ["quantity zero", withItem({ id: "si_1", quantity: 0 })],
  ["quantity negative", withItem({ id: "si_1", quantity: -2 })],
  [
    "quantity float",
    { status: 200, body: JSON.stringify(SUB).replace('"quantity":3', '"quantity":3.0') },
  ],
  ["quantity past u32", withItem({ id: "si_1", quantity: 4_294_967_297 })],
  ["quantity u32 max", withItem({ id: "si_1", quantity: 4_294_967_295 })],
  [
    "quantity past 2^53",
    {
      status: 200,
      body: JSON.stringify(SUB).replace('"quantity":3', '"quantity":18014398509481985'),
    },
  ],
  [
    "quantity u64 max",
    {
      status: 200,
      body: JSON.stringify(SUB).replace('"quantity":3', '"quantity":18446744073709551615'),
    },
  ],
  ["quantity string", withItem({ id: "si_1", quantity: "3" })],
  [
    "two items",
    withSub({
      items: {
        data: [
          { id: "si_a", quantity: 2 },
          { id: "si_b", quantity: 9 },
        ],
      },
    }),
  ],
  ["no items", withSub({ items: { data: [] } })],
  ["items absent", ok({ ...SUB, items: undefined })],
  ["item id absent", withItem({ quantity: 3 })],
  ["id absent", ok({ ...SUB, id: undefined })],
  ["customer expanded", withSub({ customer: { id: "cus_1", object: "customer" } })],
  ["status absent", ok({ ...SUB, status: undefined })],
  ["status number", withSub({ status: 3 })],
  ["metadata absent", ok({ ...SUB, metadata: undefined })],
  ["metadata empty", withSub({ metadata: {} })],
  ["another product's", withSub({ metadata: { product: "nebula" } })],
  ...[
    "0",
    "1",
    "007",
    "+5",
    "-1",
    " 5",
    "5 ",
    "",
    "5x",
    "0x10",
    "1e3",
    "4.0",
    "9007199254740991",
    "9007199254740992",
    "18446744073709551615",
    "18446744073709551616",
    "١٢",
  ].map(
    (v) =>
      [
        `installation_id ${JSON.stringify(v)}`,
        withSub({ metadata: { installation_id: v } }),
      ] as const,
  ),
  ["installation_id number", withSub({ metadata: { installation_id: 42 } })],
  ["installation_id null", withSub({ metadata: { installation_id: null } })],
  ["installation_id key cased", withSub({ metadata: { Installation_Id: "42" } })],
  ["404", err(404, "No such subscription: 'sub_1'")],
  ["500", err(500, "An unknown error occurred")],
  ["200 not JSON", { status: 200, body: "nope" }],
  ["200 JSON array", ok([1, 2])],
  ["200 JSON null", ok(null)],
];

const checkout = (
  args: Record<string, unknown>,
  answer: Answer,
  name: string,
  price?: string,
): Case => ({
  name,
  call: "checkout",
  args: {
    installation_id: 42,
    customer: null,
    seats: 2,
    trial_days: 14,
    success_url: "https://mergeloop.test/acme/settings?billing=subscribed",
    cancel_url: "https://mergeloop.test/acme/settings",
    ...args,
  },
  answer,
  ...(price === undefined ? {} : { price }),
});

const sign = (secret: string, body: Buffer, t: string) =>
  createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex");

const verify = (
  name: string,
  header: string,
  body: Buffer,
  now: number,
  secret?: string,
): Case => ({
  name,
  call: "verify",
  args: { header, body_hex: body.toString("hex"), now },
  ...(secret === undefined ? {} : { webhook_secret: secret }),
});

const verifyCases = (): Array<Case> => {
  const body = Buffer.from(
    '{"type":"customer.subscription.updated","data":{"object":{"id":"sub_1"}}}',
  );
  const T = 1_800_000_000;
  const good = sign(WEBHOOK_SECRET, body, String(T));
  const other = sign("whsec_other", body, String(T));
  const bytes = Buffer.from([0x7b, 0xff, 0x00, 0x0a, 0x7d]);
  const out: Array<Case> = [
    verify("signed now", `t=${T},v1=${good}`, body, T),
    verify("no header", "", body, T),
    verify("no time", `v1=${good}`, body, T),
    verify("no signature", `t=${T}`, body, T),
    verify("another secret's", `t=${T},v1=${other}`, body, T),
    verify(
      "signed with another secret, checked with it",
      `t=${T},v1=${other}`,
      body,
      T,
      "whsec_other",
    ),
    verify("one of two signatures", `t=${T},v1=${other},v1=${good}`, body, T),
    verify("the good one first", `t=${T},v1=${good},v1=${other}`, body, T),
    verify("a v0 signature is not read", `t=${T},v0=${good}`, body, T),
    verify("uppercase hex", `t=${T},v1=${good.toUpperCase()}`, body, T),
    verify("odd hex", `t=${T},v1=${good}0`, body, T),
    verify("a byte short", `t=${T},v1=${good.slice(0, -2)}`, body, T),
    verify("a byte more", `t=${T},v1=${good}00`, body, T),
    verify("empty signature", `t=${T},v1=`, body, T),
    verify("not hex", `t=${T},v1=zz${good.slice(2)}`, body, T),
    verify("a space after the comma", `t=${T}, v1=${good}`, body, T),
    verify("a space before the time", ` t=${T},v1=${good}`, body, T),
    verify("key in capitals", `T=${T},V1=${good}`, body, T),
    verify("time last", `v1=${good},t=${T}`, body, T),
    verify("two times, the later read", `t=1,t=${T},v1=${good}`, body, T),
    verify("two times, the bad one read", `t=${T},t=1,v1=${good}`, body, T),
    verify("a time that is no number, after a good one", `t=${T},t=x,v1=${good}`, body, T),
    verify("time with a plus", `t=+${T},v1=${sign(WEBHOOK_SECRET, body, `+${T}`)}`, body, T),
    verify("time with a plus, signed as read", `t=+${T},v1=${good}`, body, T),
    verify(
      "time with leading zeros, signed as sent",
      `t=0${T},v1=${sign(WEBHOOK_SECRET, body, `0${T}`)}`,
      body,
      T,
    ),
    verify("time with leading zeros, signed as read", `t=0${T},v1=${good}`, body, T),
    verify("time a fraction", `t=${T}.0,v1=${sign(WEBHOOK_SECRET, body, `${T}.0`)}`, body, T),
    verify("time empty", `t=,v1=${good}`, body, T),
    verify("extra equals in the signature", `t=${T},v1=${good}=`, body, T),
    verify("trailing comma", `t=${T},v1=${good},`, body, T),
    verify("empty parts", `,,t=${T},,v1=${good}`, body, T),
    verify("300 seconds late", `t=${T},v1=${good}`, body, T + 300),
    verify("301 seconds late", `t=${T},v1=${good}`, body, T + 301),
    verify("300 seconds early", `t=${T},v1=${good}`, body, T - 300),
    verify("301 seconds early", `t=${T},v1=${good}`, body, T - 301),
    verify("a negative time", `t=-5,v1=${sign(WEBHOOK_SECRET, body, "-5")}`, body, 0),
    verify("a negative time, far off", `t=-5,v1=${sign(WEBHOOK_SECRET, body, "-5")}`, body, T),
    verify("time past i64", `t=9223372036854775808,v1=${good}`, body, T),
    verify(
      "time past 2^53, near now",
      `t=9007199254740993,v1=${sign(WEBHOOK_SECRET, body, "9007199254740993")}`,
      body,
      9_007_199_254_740_992,
    ),
    verify("the body changed", `t=${T},v1=${good}`, Buffer.from(`${body.toString()} `), T),
    verify("the body empty", `t=${T},v1=${good}`, Buffer.alloc(0), T),
    verify(
      "signed empty body",
      `t=${T},v1=${sign(WEBHOOK_SECRET, Buffer.alloc(0), String(T))}`,
      Buffer.alloc(0),
      T,
    ),
    verify(
      "bytes that are no UTF-8",
      `t=${T},v1=${sign(WEBHOOK_SECRET, bytes, String(T))}`,
      bytes,
      T,
    ),
    verify("signed with the empty secret", `t=${T},v1=${sign("", body, String(T))}`, body, T, ""),
    verify(
      "many signatures, the last good",
      `t=${T},${Array.from({ length: 20 }, () => `v1=${other}`).join(",")},v1=${good}`,
      body,
      T,
    ),
  ];
  return out;
};

export const cases = (): Array<Case> => [
  ...SESSION_ANSWERS.map(([n, a]) => checkout({}, a, `checkout: ${n}`)),
  checkout(
    { customer: "cus_1", trial_days: null },
    SESSION_ANSWERS[0]?.[1] as Answer,
    "checkout: a customer, no trial",
  ),
  checkout(
    { customer: "cus_1", trial_days: 14, seats: 1 },
    SESSION_ANSWERS[0]?.[1] as Answer,
    "checkout: a customer and a trial",
  ),
  checkout(
    { seats: 4_294_967_295, installation_id: 9_007_199_254_740_991 },
    SESSION_ANSWERS[0]?.[1] as Answer,
    "checkout: the largest seats and id",
  ),
  checkout(
    {
      success_url: "https://merge loop.test/a&b=c/settings?billing=subscribed#x",
      cancel_url: "https://mergeloop.test/ü/~*-._+%20/settings",
      customer: "cus_&=+ ",
    },
    SESSION_ANSWERS[0]?.[1] as Answer,
    "checkout: every character the form encodes",
    "price_a&b=c d+é",
  ),
  ...SESSION_ANSWERS.map(([n, a]) => ({
    name: `portal: ${n}`,
    call: "portal" as const,
    args: { customer: "cus_1", return_url: "https://mergeloop.test/acme/settings" },
    answer: a,
  })),
  {
    name: "portal: every character the form encodes",
    call: "portal",
    args: { customer: "cus_&=+ é", return_url: "https://x.test/a b?c=d&e=f#g" },
    answer: SESSION_ANSWERS[0]?.[1] as Answer,
  },
  ...SUBSCRIPTION_ANSWERS.map(([n, a]) => ({
    name: `subscription: ${n}`,
    call: "subscription" as const,
    args: { id: "sub_1" },
    answer: a,
  })),
  ...(
    [
      [1, 2],
      [2, 2],
      [3, 2],
      [0, 1],
      [1, 0],
      [5, 4_294_967_295],
    ] as const
  ).map(([quantity, seats]) => ({
    name: `set_seats: ${quantity} to ${seats}`,
    call: "set_seats" as const,
    args: {
      subscription: {
        customer: "cus_1",
        id: "sub_1",
        item: "si_1",
        status: "active",
        quantity,
        trial_end: null,
      },
      seats,
    },
    answer: ok({ id: "sub_1" }),
  })),
  ...SESSION_ANSWERS.filter(([n]) => !n.includes("url")).map(([n, a]) => ({
    name: `set_seats: ${n}`,
    call: "set_seats" as const,
    args: {
      subscription: {
        customer: "cus_1",
        id: "sub_1",
        item: "si_1",
        status: "active",
        quantity: 1,
        trial_end: null,
      },
      seats: 2,
    },
    answer: a,
  })),
  ...verifyCases(),
];

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const c of cases()) process.stdout.write(`${JSON.stringify(c)}\n`);
}
