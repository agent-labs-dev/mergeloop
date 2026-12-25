// What goes to Stripe and what is read out of its answers, as `crates/billing/src/stripe.rs`
// makes and reads them, with no network: each form, field for field and in its order, encoded as
// reqwest's `form` encodes it; each answer read as serde_json's `Value` reads it, an integer by
// its text; each failure in the words `{e:#}` gives it; and the webhook's signature, checked as
// `verify` checks it. `test/fixtures/stripe/` runs the Rust's own client on the same cases and
// `stripe.test.ts` holds this module to every byte it recorded.

/** Stripe's API. */
export const API = "https://api.stripe.com";

/** How old a webhook's signed time may be, either way: the Rust's `WEBHOOK_TOLERANCE_SECS`. */
export const WEBHOOK_TOLERANCE_SECS = 300n;

/** A form: its fields in the order they are sent. */
export type Form = ReadonlyArray<readonly [string, string]>;

/**
 * `application/x-www-form-urlencoded`, as reqwest's `form` (serde_urlencoded) writes it: every byte
 * but ASCII letters, digits and `*-._` escaped, a space as `+`. The URL standard's serializer,
 * which `URLSearchParams` is, escapes the same set the same way.
 */
export const encodeForm = (form: Form): string =>
  new URLSearchParams(form as Array<[string, string]>).toString();

/** What a checkout subscribes, as `Billing::checkout` hands it to `Stripe::checkout`. */
export interface CheckoutArgs {
  readonly price: string;
  readonly installationId: number;
  readonly customer: string | undefined;
  readonly seats: number;
  readonly trialDays: number | undefined;
  readonly successUrl: string;
  readonly cancelUrl: string;
}

/** `Stripe::checkout`'s form. */
export const checkoutForm = (a: CheckoutArgs): Form => {
  const id = String(a.installationId);
  const form: Array<readonly [string, string]> = [
    ["mode", "subscription"],
    ["line_items[0][price]", a.price],
    ["line_items[0][quantity]", String(a.seats)],
    ["success_url", a.successUrl],
    ["cancel_url", a.cancelUrl],
    ["client_reference_id", id],
    ["subscription_data[metadata][installation_id]", id],
  ];
  if (a.trialDays !== undefined) {
    form.push(
      ["subscription_data[trial_period_days]", String(a.trialDays)],
      ["payment_method_collection", "if_required"],
      ["subscription_data[trial_settings][end_behavior][missing_payment_method]", "cancel"],
    );
  }
  if (a.customer !== undefined) form.push(["customer", a.customer]);
  return form;
};

/** `Stripe::portal`'s form. */
export const portalForm = (customer: string, returnUrl: string): Form => [
  ["customer", customer],
  ["return_url", returnUrl],
];

/**
 * `Stripe::set_seats`' form: a seat added is charged for the rest of the period, prorated; a seat
 * freed is not refunded. `quantity` is the subscription's as the caller has it.
 */
export const seatsForm = (
  s: { readonly item: string; readonly quantity: number },
  seats: number,
): Form => [
  ["items[0][id]", s.item],
  ["items[0][quantity]", String(seats)],
  ["proration_behavior", seats > s.quantity ? "create_prorations" : "none"],
];

/** A subscription's path. A Stripe id is letters, digits and `_`, which escaping leaves as they are. */
export const subscriptionPath = (id: string) => `/v1/subscriptions/${encodeURIComponent(id)}`;

// ---------------------------------------------------------------------------------------------
// Answers, read as serde_json reads them.

/** A JSON number as its text: serde_json tells `3` from `3.0`, and `JSON.parse` does not. */
export class Num {
  constructor(readonly raw: string) {}
}

/** Parsed JSON whose numbers are `Num`. */
export type Value =
  | null
  | boolean
  | string
  | Num
  | ReadonlyArray<Value>
  | { readonly [k: string]: Value };

/** The text as JSON, every number kept as its text; `undefined` for text that is no JSON. */
export const parseValue = (text: string): Value | undefined => {
  try {
    return JSON.parse(
      text,
      function (this: unknown, _key: string, value: unknown, context?: { source?: string }) {
        if (typeof value !== "number") return value;
        // Every engine this runs on gives a primitive's source text (`JSON.parse` source text access).
        if (context?.source === undefined) throw new Error("JSON.parse gives no source text here");
        return new Num(context.source);
      },
    ) as Value;
  } catch (e) {
    if (e instanceof SyntaxError) return undefined;
    throw e;
  }
};

const isObject = (v: Value | undefined): v is { readonly [k: string]: Value } =>
  typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Num);

/** `v[k1][k2]...` as serde_json's `Index`: a key of an object, an index of an array, else `null`. */
export const at = (v: Value | undefined, ...path: ReadonlyArray<string | number>): Value => {
  let cur: Value | undefined = v;
  for (const k of path) {
    if (typeof k === "number")
      cur = Array.isArray(cur) ? (cur as ReadonlyArray<Value>)[k] : undefined;
    else cur = isObject(cur) && Object.hasOwn(cur, k) ? cur[k] : undefined;
    if (cur === undefined) return null;
  }
  return cur ?? null;
};

/** `as_str`. */
export const asStr = (v: Value): string | undefined => (typeof v === "string" ? v : undefined);

const U64_MAX = (1n << 64n) - 1n;
const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/**
 * The integer a number's text is, as serde_json reads it: an integer only without a fraction or
 * an exponent; `-0` is a float. Past `u64`, or below `i64`, it is a float.
 */
const integerOf = (v: Value): bigint | undefined => {
  if (!(v instanceof Num) || !/^-?(0|[1-9][0-9]*)$/.test(v.raw) || v.raw === "-0") return undefined;
  const n = BigInt(v.raw);
  return n > U64_MAX || n < I64_MIN ? undefined : n;
};

/** `as_u64`. */
export const asU64 = (v: Value): bigint | undefined => {
  const n = integerOf(v);
  return n !== undefined && n >= 0n ? n : undefined;
};

/** `as_i64`. */
export const asI64 = (v: Value): bigint | undefined => {
  const n = integerOf(v);
  return n !== undefined && n <= I64_MAX ? n : undefined;
};

/** `str::parse::<u64>`: an optional `+`, then ASCII digits, at most `u64::MAX`. */
export const parseU64 = (s: string): bigint | undefined => {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const n = BigInt(s.startsWith("+") ? s.slice(1) : s);
  return n <= U64_MAX ? n : undefined;
};

/** `str::parse::<i64>`: an optional sign, then ASCII digits, within `i64`. */
export const parseI64 = (s: string): bigint | undefined => {
  if (!/^[+-]?[0-9]+$/.test(s)) return undefined;
  const n = BigInt(s.startsWith("+") ? s.slice(1) : s);
  return n >= I64_MIN && n <= I64_MAX ? n : undefined;
};

/** A read that failed, in the Rust's words: `.context("…")` with nothing under it. */
export class Unread {
  constructor(readonly message: string) {}
}

/** `url`: a session's URL. */
export const sessionUrl = (session: Value): string | Unread =>
  asStr(at(session, "url")) ?? new Unread("session url");

/** The subscription, as `Stripe::subscription` reads it: Stripe's seconds and its integers whole. */
export interface SubscriptionRead {
  readonly id: string;
  readonly customer: string;
  readonly item: string;
  readonly status: string;
  /** `item["quantity"].as_u64().unwrap_or(1) as u32`. */
  readonly quantity: number;
  /** Unix seconds. */
  readonly trialEnd: bigint | undefined;
  /** The installation its metadata names. */
  readonly installationId: bigint | undefined;
  /** Its first item's price. Not the Rust's. */
  readonly price: string | undefined;
  /** Its first item's price's product: MergeLoop's subscription is for MergeLoop's. Not the Rust's. */
  readonly product: string | undefined;
  /** When Stripe made it, unix seconds: of two, the newer. Not the Rust's. */
  readonly created: bigint | undefined;
}

/** `Stripe::subscription`, from the answer. */
export const readSubscription = (s: Value): SubscriptionRead | Unread => {
  const item = at(s, "items", "data", 0);
  const id = asStr(at(s, "id"));
  if (id === undefined) return new Unread("subscription id");
  const customer = asStr(at(s, "customer"));
  if (customer === undefined) return new Unread("subscription customer");
  const itemId = asStr(at(item, "id"));
  if (itemId === undefined) return new Unread("subscription item");
  const status = asStr(at(s, "status"));
  if (status === undefined) return new Unread("subscription status");
  const installation = asStr(at(s, "metadata", "installation_id"));
  return {
    id,
    customer,
    item: itemId,
    status,
    quantity: Number(BigInt.asUintN(32, asU64(at(item, "quantity")) ?? 1n)),
    trialEnd: asI64(at(s, "trial_end")),
    installationId: installation === undefined ? undefined : parseU64(installation),
    price: asStr(at(item, "price", "id")),
    product: asStr(at(item, "price", "product")),
    created: asI64(at(s, "created")),
  };
};

/** A list's objects: `data`, newest first. */
export const listOf = (v: Value): ReadonlyArray<Value> => {
  const data = at(v, "data");
  return Array.isArray(data) ? (data as ReadonlyArray<Value>) : [];
};

/** Whether a list has more past this page (`has_more`): anything but `false` is more. */
export const hasMore = (v: Value): boolean => at(v, "has_more") !== false;

/** The metadata key a checkout session carries the digest of its form under. */
export const FORM_MARK = "mergeloop_form";

/** A checkout session, as a checkout asks Stripe of its customer's: not read by the Rust. */
export interface SessionRead {
  readonly id: string;
  readonly status: string | undefined;
  readonly url: string | undefined;
  /** The digest of the form it was made with, as `FORM_MARK` carries it. */
  readonly form: string | undefined;
}

export const readSession = (s: Value): SessionRead | Unread => {
  const id = asStr(at(s, "id"));
  if (id === undefined) return new Unread("session id");
  return {
    id,
    status: asStr(at(s, "status")),
    url: asStr(at(s, "url")),
    form: asStr(at(s, "metadata", FORM_MARK)),
  };
};

/** The customer a workspace's checkouts are for: named by its installation, as its subscription. */
export const customerForm = (installationId: number): Form => [
  ["metadata[installation_id]", String(installationId)],
];

// ---------------------------------------------------------------------------------------------
// Failures, in the Rust's words.

/** `http::StatusCode`'s canonical reasons (http 1.5.0), as its `Display` shows them. */
const REASONS: Readonly<Record<number, string>> = {
  100: "Continue",
  101: "Switching Protocols",
  102: "Processing",
  103: "Early Hints",
  200: "OK",
  201: "Created",
  202: "Accepted",
  203: "Non Authoritative Information",
  204: "No Content",
  205: "Reset Content",
  206: "Partial Content",
  207: "Multi-Status",
  208: "Already Reported",
  226: "IM Used",
  300: "Multiple Choices",
  301: "Moved Permanently",
  302: "Found",
  303: "See Other",
  304: "Not Modified",
  305: "Use Proxy",
  307: "Temporary Redirect",
  308: "Permanent Redirect",
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  407: "Proxy Authentication Required",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  411: "Length Required",
  412: "Precondition Failed",
  413: "Payload Too Large",
  414: "URI Too Long",
  415: "Unsupported Media Type",
  416: "Range Not Satisfiable",
  417: "Expectation Failed",
  418: "I'm a teapot",
  421: "Misdirected Request",
  422: "Unprocessable Entity",
  423: "Locked",
  424: "Failed Dependency",
  425: "Too Early",
  426: "Upgrade Required",
  428: "Precondition Required",
  429: "Too Many Requests",
  431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
  505: "HTTP Version Not Supported",
  506: "Variant Also Negotiates",
  507: "Insufficient Storage",
  508: "Loop Detected",
  510: "Not Extended",
  511: "Network Authentication Required",
};

/** A status as `StatusCode`'s `Display` shows it. */
export const statusText = (status: number) =>
  `${status} ${REASONS[status] ?? "<unknown status code>"}`;

/** `json`'s refusal: `{path}: Stripe answered {status}: {message}`, the message Stripe's own. */
export const refusalMessage = (path: string, status: number, body: Value) =>
  `${path}: Stripe answered ${statusText(status)}: ${asStr(at(body, "error", "message")) ?? "no message"}`;

/**
 * `json`'s `not JSON`, as far as it is ours to say: the Rust's goes on with serde_json's own
 * words for where the text stopped being JSON, which this does not reproduce.
 */
export const notJsonMessage = (path: string) =>
  `${path}: not JSON: error decoding response body for url (${API}${path})`;

// ---------------------------------------------------------------------------------------------
// The webhook's signature.

/** `hex::decode`: an even number of hex digits, either case. */
export const hexDecode = (s: string): Uint8Array | undefined => {
  if (s.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(s)) return undefined;
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(s.slice(2 * i, 2 * i + 2), 16);
  return out;
};

/**
 * The header, as `verify` parses it: `,`-separated parts, each split at its first `=`; each `t`
 * sets the time (one that does not parse unsets it), each `v1` that is hex is a signature. Nothing
 * is trimmed, and keys are matched as written.
 */
export const parseSignature = (header: string) => {
  let time: bigint | undefined;
  const signatures: Array<Uint8Array> = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const [key, value] = [part.slice(0, eq), part.slice(eq + 1)];
    if (key === "t") time = parseI64(value);
    else if (key === "v1") {
      const bytes = hexDecode(value);
      if (bytes !== undefined) signatures.push(bytes);
    }
  }
  return { time, signatures };
};

const utf8 = new TextEncoder();

/**
 * `verify`: whether `header` signs `body`, recently, with `secret`. HMAC-SHA256 over the time as
 * it parsed, a `.`, and the body's bytes as they arrived; any `v1` may match, as one does while a
 * secret rolls. Each is checked by the platform's own constant-time `crypto.subtle.verify` (in
 * Node and in workerd), never compared by us. No network: WebCrypto computes the MAC here.
 */
export const verifySignature = async (
  secret: string,
  header: string,
  body: Uint8Array,
  nowSecs: bigint,
): Promise<boolean> => {
  const { time, signatures } = parseSignature(header);
  if (time === undefined) return false;
  const off = nowSecs - time;
  if ((off < 0n ? -off : off) > WEBHOOK_TOLERANCE_SECS) return false;
  if (signatures.length === 0) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    utf8.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const prefix = utf8.encode(`${time}.`);
  const signed = new Uint8Array(prefix.length + body.length);
  signed.set(prefix);
  signed.set(body, prefix.length);
  // Every signature is checked, whichever matches.
  let any = false;
  for (const s of signatures) {
    any = (await crypto.subtle.verify("HMAC", key, s as Uint8Array<ArrayBuffer>, signed)) || any;
  }
  return any;
};
