// The gate's sender: one request from a container, decided (`decide.ts`), granted or refused by the
// runner in the one step of the run's custody (`custody.ts`) that sees it, then sent upstream with
// its row's token injected.
//
// - Props that do not decode get a bare 404, and touch nothing: no custody, no budget, no record.
// - A refusal answers 403 with its reason in the body, so the job's output can show it, and is
//   recorded as a denial. Once the job's budget of denials is spent, a refusal is 429, with no
//   call to the runner at all: neither custody nor the denials record hears of it. That holds for
//   a request `decide` allows that the runner has already said it will refuse: a credential it
//   refused (a window never reopens), or the budget of requests once spent. Every refusal cancels
//   the request's body.
// - A request on an external row counts against the job's budget of requests, in the same answer
//   as its grant; past it, 429, recorded, and no window sees it. The mailbox, the model proxy and
//   the bundle's parts are not external, and count against neither that budget nor the response
//   bytes. Nothing is awaited between a grant and the fetch it is for.
// - A token goes on only as custody grants it: a git row's as the Rust's job sent one, `Basic` of
//   `x-access-token:<token>`; the API's (row P3) as `Bearer`. `decide` keeps the container's own
//   `authorization` on no external row.
// - Upstream is fetched with `redirect: "manual"`: a redirect goes back to the container as it
//   came, and the request that follows it passes the gate again, as any other.
// - What an external row's upstream answers is read within the job's budget of response bytes: a
//   pool for the job, filled a lease at a time from the runner and spent byte by byte, whatever the
//   response. Responses short of bytes at once wait on the one lease being asked for. A chunk is
//   split at the bytes granted, which go out before the next lease is asked for. Past the budget,
//   the body is cut. An eviction loses at most one lease's unspent bytes.
// - The response goes back as upstream's bytes, not encoded again, with its declared length.
import { type Budgets, RESPONSE_LEASE } from "./budgets.ts";
import type * as Custody from "./custody.ts";
import { type Decision, type Denial, decide, type Reason } from "./decide.ts";
import type { Credential } from "./rows.ts";

export interface Deps {
  /**
   * The runner's answer to one request, in one transaction of its record: the custody step, with
   * the job's budget of requests checked and spent for a request to an external host. Nothing is
   * awaited between this answer and the fetch.
   */
  readonly grant: (decision: Decision, external: boolean) => Promise<Custody.Grant>;
  readonly budgets: Budgets;
  /**
   * Sends the request upstream. `body` and `length` are both null for a request with no body
   * (GET, HEAD); otherwise `length` is the body's declared length, or null for a chunked one.
   *
   * Its answer is upstream's as sent: its body the bytes upstream sent, not decoded, and its
   * headers upstream's, so `content-encoding` and `content-length` describe those bytes. In a
   * Worker, a `fetch` that leaves the body encoded (`encodeResponseBody: "manual"`).
   */
  readonly fetch: (
    url: string,
    init: {
      readonly method: string;
      readonly headers: ReadonlyArray<readonly [string, string]>;
      readonly body: ReadableStream<Uint8Array> | null;
      readonly length: number | null;
      readonly redirect: "manual";
    },
  ) => Promise<Response>;
  /** The bytes a lease of response bytes holds: `RESPONSE_LEASE`, but in a test. */
  readonly lease?: number;
}

// Two workerd options the DOM types lack. A Worker's `Response` encodes its body again per its
// `content-encoding` unless `encodeBody` is "manual", and sends a stream's `content-length` only
// when the stream says its length (`expectedLength`); without one it drops the header and sends the
// body chunked. Node ignores both.
interface WorkerdResponseInit {
  readonly encodeBody: "manual";
}

/** A response's declared length, when it declares one. */
const lengthOf = (headers: Headers): number | undefined => {
  const value = headers.get("content-length");
  return value !== null && /^\d{1,15}$/.test(value) ? Number(value) : undefined;
};

/** Rows whose token goes to GitHub's API, as `Bearer`; every other row's is git's. */
const BEARER = new Set(["P3"]);

/** The `authorization` header a row's token goes in. */
export const authorization = (row: string, token: string) =>
  BEARER.has(row) ? `Bearer ${token}` : `Basic ${btoa(`x-access-token:${token}`)}`;

const denialOf = (url: string, host: string, reason: Reason): Denial => {
  let path = "";
  try {
    const u = new URL(url);
    path = `${u.pathname}${u.search}`;
  } catch {
    // The decision refused it; its path is not needed to say so.
  }
  return { host, reason, path: path.slice(0, 256) };
};

/** A sender for one run: what it keeps across requests is the pool of response bytes. */
export const sender = (deps: Deps) => {
  const lease = deps.lease ?? RESPONSE_LEASE;
  /** Response bytes leased from the runner and not yet spent. */
  let pool = 0;
  /** The job's budget of denials is spent: no refusal reaches the runner again. */
  let deniedSpent = false;
  /**
   * What the runner's grants have said for good: credentials refused (a window never reopens), and
   * the job's budget of requests spent (it never grows). Past the denials' budget, a request either
   * says will be refused is refused here, with no call to the runner; any other still asks.
   */
  const closed = new Set<Credential>();
  let overBudget = false;

  /** The one lease being asked for, which every response short of bytes waits on. */
  let refilling: Promise<boolean> | undefined;
  const refill = () =>
    (refilling ??= deps.budgets
      .responseBytes(lease)
      .then((ok) => {
        if (ok) pool += lease;
        return ok;
      })
      .finally(() => {
        refilling = undefined;
      }));
  /** Bytes of the pool to spend now, at most `n`, waiting on a lease when it is empty. */
  const take = async (n: number) => {
    while (pool === 0)
      if (!(await refill()))
        throw new Error("mergeloop gate: the job's budget of response bytes is spent");
    const got = Math.min(pool, n);
    pool -= got;
    return got;
  };

  /**
   * `body` read within the budget: each chunk split at the bytes the pool holds, the granted part
   * delivered before the next lease is asked for. A stream pulls only with its queue empty, so a
   * cut finds every granted byte already read.
   */
  const metered = (body: ReadableStream<Uint8Array>, length: number | undefined) => {
    const reader = body.getReader();
    let rest: Uint8Array = new Uint8Array(0);
    const source = {
      // workerd's own option, which a variable carries past the DOM type.
      expectedLength: length,
      async pull(out: ReadableStreamDefaultController<Uint8Array>) {
        while (rest.length === 0) {
          const next = await reader.read();
          if (next.done) return out.close();
          rest = next.value;
        }
        const n = await take(rest.length).catch(async (e: unknown) => {
          await reader.cancel().catch(() => {});
          throw e;
        });
        out.enqueue(rest.subarray(0, n));
        rest = rest.subarray(n);
      },
      cancel: (reason: unknown) => reader.cancel(reason),
    };
    return new ReadableStream<Uint8Array>(source);
  };

  const refuse = async (req: Request, denial: Denial, recorded = true): Promise<Response> => {
    await req.body?.cancel().catch(() => {});
    if (!deniedSpent && recorded && !(await deps.budgets.denied(denial))) deniedSpent = true;
    if (deniedSpent) return new Response("mergeloop gate: refused (denials)", { status: 429 });
    return new Response(
      `mergeloop gate: refused (${denial.reason}): ${denial.host}${denial.path}`,
      { status: denial.reason === "budget" ? 429 : 403, headers: { "content-type": "text/plain" } },
    );
  };

  return async (props: unknown, req: Request): Promise<Response> => {
    const decision = decide(props, {
      method: req.method,
      url: req.url,
      headers: req.headers.entries(),
    });
    if (decision._tag === "Deny" && decision.reason === "props") {
      await req.body?.cancel().catch(() => {});
      return new Response(null, { status: 404 });
    }
    if (decision._tag === "Deny" && deniedSpent) return refuse(req, decision.denial, false);
    const external = decision._tag === "Allow" && decision.url.startsWith("https://");
    if (decision._tag === "Allow" && deniedSpent) {
      const host = new URL(decision.url).host;
      if (decision.credential !== null && closed.has(decision.credential))
        return refuse(req, denialOf(decision.url, host, "window"));
      if (external && overBudget) return refuse(req, denialOf(decision.url, host, "budget"));
    }
    const grant = await deps.grant(decision, external);
    if (decision._tag === "Deny") return refuse(req, decision.denial);
    const host = new URL(decision.url).host;
    if (grant._tag === "Refused") {
      if (decision.credential !== null) closed.add(decision.credential);
      return refuse(req, denialOf(decision.url, host, "window"));
    }
    if (grant._tag === "OverBudget") {
      overBudget = true;
      return refuse(req, denialOf(decision.url, host, "budget"));
    }
    const headers = [...decision.headers];
    if (grant._tag === "Inject")
      headers.push(["authorization", authorization(decision.row, grant.token)]);
    const bodyless = decision.method === "GET" || decision.method === "HEAD";
    const answer = await deps.fetch(decision.url, {
      method: decision.method,
      headers,
      // A GET or HEAD has no body: `decide` refused one that said it had.
      body: req.body,
      length: bodyless ? null : decision.length,
      redirect: "manual",
    });
    const init: ResponseInit & WorkerdResponseInit = {
      status: answer.status,
      statusText: answer.statusText,
      headers: answer.headers,
      encodeBody: "manual",
    };
    const body =
      answer.body === null || !external
        ? answer.body
        : metered(answer.body, lengthOf(answer.headers));
    return new Response(body, init);
  };
};
