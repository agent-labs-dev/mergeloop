// What a Responses answer echoes fits the event that carries it, however the provider encodes it.
// For each place a request's echoed strings sit (a tool's description, the cache key, a metadata
// value, a metadata key) × each class of content (`CLASSES`) × each encoder (`ENCODERS`): the
// largest request the check takes is accepted, and its echo at each money event is read, relayed
// and settled once; one character more is refused by the handler with nothing sent or reserved.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as Redacted from "effect/Redacted";
import { describe, expect, it } from "vitest";
import { Bodies } from "../../src/bodies.ts";
import { withoutOfferedSearch } from "../../src/deny.ts";
import { type Grant, UPSTREAMS } from "../../src/grant.ts";
import { handle, type ModelProxy } from "../../src/handler.ts";
import { memoryRecord } from "../../src/job.ts";
import type { Json } from "../../src/json.ts";
import { responsesUsage, settle } from "../../src/meter.ts";
import { type Call, MAX_LINE, relay } from "../../src/relay.ts";
import { decide, ECHO_MAX, NUMBER_MAX, worstEncoded } from "../../src/request.ts";
import { derive, type Recorded } from "../../src/shape.ts";
import { CLASSES, ENCODERS } from "../encoders.ts";
import { drain, text } from "../upstream.ts";

const run = JSON.parse(
  readFileSync(
    join(
      new URL(".", import.meta.url).pathname,
      "..",
      "..",
      "recordings",
      "codex-openrouter-other-shell.json",
    ),
    "utf8",
  ),
) as { requests: Array<Recorded> };
const request = run.requests.findLast((r) => r.method === "POST") as Recorded;
const body = JSON.parse(request.body) as Record<string, Json>;
const TOKEN = "job_ZWNob2VuY29kZXJzLXRva2VuLWZvci10aGUtdGVzdHM";
const grant: Grant = {
  provider: "openrouter",
  model: body.model as string,
  credential: { kind: "apiKey", key: Redacted.make("sk-or-PLANTED0encoders0Q7vX2mN9") },
};

type Obj = Record<string, Json>;
/** Each place an echoed string sits: `content` put there, in a copy of the recorded body. */
const PLACES: ReadonlyArray<readonly [string, (b: Obj, content: string) => void]> = [
  [
    "a tool's description",
    (b, c) => {
      const tool = (b.tools as Array<Obj>).find((t) => t.type === "function") as Obj;
      tool.description = c;
    },
  ],
  [
    "the cache key",
    (b, c) => {
      b.prompt_cache_key = c;
    },
  ],
  [
    "a metadata value",
    (b, c) => {
      (b.client_metadata as Obj).echo = c;
    },
  ],
  [
    "a metadata key",
    (b, c) => {
      (b.client_metadata as Obj)[`k${c}`] = "v";
    },
  ],
];

const echoed = (b: Obj): Obj => {
  const { input: _, ...rest } = withoutOfferedSearch(b) as Obj;
  return rest;
};
const placed = (put: (b: Obj, c: string) => void, c: string) => {
  const b = structuredClone(body);
  b.client_metadata ??= {};
  put(b, c);
  return b;
};
/** The most of `ch` the check takes at `put`, and one more. */
const atAndPast = (put: (b: Obj, c: string) => void, ch: string) => {
  const base = worstEncoded(echoed(placed(put, "")));
  const n = Math.floor((ECHO_MAX - base) / (6 * ch.length));
  return [placed(put, ch.repeat(n)), placed(put, ch.repeat(n + 1))] as const;
};

const usage = { input_tokens: 12, output_tokens: 7 };
const cost = settle(grant, responsesUsage(usage));

const settled = async (sent: Obj, money: string, write: (v: Json) => string) => {
  const ends: Array<string> = [];
  const call: Call = {
    api: "responses",
    grant,
    token: TOKEN,
    ledger: {
      settle: async (a) => void ends.push(`settle:${a}`),
      cut: async () => void ends.push("cut"),
      answered: async () => {},
    },
    abort: () => {},
    endedByJob: () => false,
    writes: "none",
  };
  const response = (status: string, extra: Obj = {}) => ({
    id: "resp_e",
    object: "response",
    status,
    ...echoed(sent),
    output: [],
    ...extra,
  });
  const created = write({
    type: "response.created",
    sequence_number: 0,
    response: response("in_progress"),
  });
  const ended = write({
    type: money,
    sequence_number: 1,
    response: response(money === "response.completed" ? "completed" : "incomplete", { usage }),
  });
  // Each a valid encoding of its value, and within what one event may be.
  expect(JSON.parse(ended).type).toBe(money);
  expect(new TextEncoder().encode(ended).length).toBeLessThanOrEqual(MAX_LINE);
  const sse = `event: response.created\ndata: ${created}\n\nevent: ${money}\ndata: ${ended}\n\n`;
  const r = await drain(await relay(call, new Response(text(sse))));
  return { ended: r.ended, ends };
};

const refusedBeforeReserved = async (past: Obj, shapes: ReturnType<typeof derive>) => {
  const { record, memory } = memoryRecord({
    token: TOKEN,
    running: true,
    deadline: Date.now() + 60_000,
    provider: "openrouter",
    model: grant.model,
  });
  let sent = 0;
  const proxy: ModelProxy = {
    job: "job",
    record,
    credential: async () => grant.credential,
    shapes,
    upstreams: UPSTREAMS,
    fetch: async () => {
      sent++;
      return new Response(null, { status: 500 });
    },
    bodies: new Bodies(),
    waitUntil: () => {},
  };
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(request.headers)) headers[k.toLowerCase()] = v;
  headers.authorization = `Bearer ${TOKEN}`;
  delete headers["x-api-key"];
  delete headers.host;
  delete headers.connection;
  const raw = JSON.stringify(past);
  headers["content-length"] = String(text(raw).length);
  const res = await handle(
    proxy,
    new Request(`http://models.mergeloop.internal${request.path}`, {
      method: "POST",
      headers,
      body: raw,
    }),
  );
  return [res.status, sent, memory.requests, memory.inFlight.size, memory.spent];
};

describe("an echo fits its event, whatever the encoder (generated)", () => {
  let cases = 0;
  for (const [where, put] of PLACES)
    for (const [kind, ch] of CLASSES)
      it(`${where}, ${kind}`, async () => {
        const [at, past] = atAndPast(put, ch);
        const shapes = derive([
          { ...request, body: JSON.stringify(at) },
          { ...request, body: JSON.stringify(past) },
        ]);
        const d = decide(
          {
            method: "POST",
            path: request.path,
            headers: Object.fromEntries(
              Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]),
            ),
            body: text(JSON.stringify(at)),
          },
          grant,
          shapes,
          UPSTREAMS,
        );
        expect([where, kind, d._tag]).toEqual([where, kind, "Forward"]);
        if (d._tag !== "Forward") return;
        for (const money of ["response.completed", "response.incomplete"])
          for (const [encoder, write] of ENCODERS) {
            const label = [where, kind, money, encoder];
            expect([label, await settled(d.value as Obj, money, write)]).toEqual([
              label,
              { ended: "close", ends: [`settle:${cost}`] },
            ]);
            cases++;
          }
        expect([where, kind, await refusedBeforeReserved(past, shapes)]).toEqual([
          where,
          kind,
          [400, 0, 0, 0, 0],
        ]);
      });

  it("a schema's numbers, as many as the check takes, fit in every encoding", async () => {
    const put = (b: Obj, n: number) => {
      const tool = (b.tools as Array<Obj>).find((t) => t.type === "function") as Obj;
      const params = structuredClone(tool.parameters) as Obj & { properties: Obj };
      params.properties.limit = {
        type: "number",
        enum: Array.from({ length: n }, () => -0.1234567),
      };
      tool.parameters = params;
    };
    const with_ = (n: number) => {
      const b = structuredClone(body);
      put(b, n);
      return b;
    };
    const base = worstEncoded(echoed(with_(0)));
    const n = Math.floor((ECHO_MAX - base) / (NUMBER_MAX + 1));
    const at = with_(n);
    const shapes = derive([{ ...request, body: JSON.stringify(at) }]);
    const d = decide(
      {
        method: "POST",
        path: request.path,
        headers: Object.fromEntries(
          Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]),
        ),
        body: text(JSON.stringify(at)),
      },
      grant,
      shapes,
      UPSTREAMS,
    );
    expect(d._tag).toBe("Forward");
    if (d._tag !== "Forward") return;
    for (const [encoder, write] of ENCODERS)
      expect([encoder, await settled(d.value as Obj, "response.completed", write)]).toEqual([
        encoder,
        { ended: "close", ends: [`settle:${cost}`] },
      ]);
    expect(
      await refusedBeforeReserved(
        with_(n + 1),
        derive([{ ...request, body: JSON.stringify(with_(n + 1)) }]),
      ),
    ).toEqual([400, 0, 0, 0, 0]);
  });

  it("covered every place, class, money event and encoder", () => {
    expect(cases).toBe(PLACES.length * CLASSES.length * 2 * ENCODERS.length);
  });
});
