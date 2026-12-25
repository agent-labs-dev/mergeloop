// The model proxy behind the gate, over the runner object's record: each of the record's calls is
// the object's, about the run the props name; a call through the proxy's own handler, to a fake
// provider, settles into the attempt's meter row; an answer made after the request was given up
// is let go of; and props that name no run reach no record.

import { describe, expect, it } from "@effect/vitest";
import type { Rows } from "@mergeloop/gate";
import { type Credential, type Provider, REAL_CLOCK } from "@mergeloop/proxy";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as JR from "../src/JobRunner.ts";
import * as JO from "../src/JobRunnerObject.ts";
import * as Meter from "../src/meter.ts";
import * as Models from "../src/models.ts";
import { harness, requestOf } from "../src/testing.ts";

const caller = { attempt: 1, run: 1 };
const text = (s: string) => new TextEncoder().encode(s);

/** A provider's streamed answer: ten tokens read, five written. */
const answered = () =>
  new Response(
    text(
      `${[
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"claude-opus-5-5","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":10,"output_tokens":1}}}',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":5}}',
        'event: message_stop\ndata: {"type":"message_stop"}',
      ].join("\n\n")}\n\n`,
    ),
    { headers: { "content-type": "text/event-stream" } },
  );

const credential: Credential = { kind: "apiKey", key: Redacted.make("fake-provider-key") };

describe("the proxy's record", () => {
  it.effect("is the object's, each call about the props' run", () =>
    Effect.gen(function* () {
      const log: Array<string> = [];
      const said =
        (name: string, answer: unknown = undefined) =>
        (c: { readonly attempt: number; readonly run: number }, ...rest: Array<unknown>) =>
          Effect.sync(() => {
            log.push(`${name} ${c.attempt}/${c.run} ${JSON.stringify(rest)}`);
            return answer;
          });
      const runner = {
        proxyAccess: said("access"),
        proxyAdmit: said("admit", { _tag: "Ended" }),
        proxyWithdraw: said("withdraw"),
        proxySettle: said("settle"),
        proxyCut: said("cut"),
        proxyAnswered: said("answered"),
        proxyEvent: said("event"),
        proxyEnded: said("ended", true),
      } as unknown as Models.Runner;
      let lookups = 0;
      const runnerOf = Effect.sync(() => {
        lookups += 1;
        return runner;
      });
      const record = Models.recordOf(runnerOf, { attempt: 2, run: 3 }, yield* Effect.context());
      yield* Effect.promise(async () => {
        await record.access();
        await record.admit("generation", "usd", 1.5, 999, 4);
        await record.withdraw(4);
        await record.settle(7, 0.25);
        await record.cut(7);
        await record.answered("model-response");
        await record.event({ kind: "proxy-cap", cap: "spend" });
        await record.ended();
      });
      expect(log).toEqual([
        "access 2/3 []",
        // Judged by the object's own clock: the proxy's time is not handed on.
        'admit 2/3 ["generation","usd",1.5,4]',
        "withdraw 2/3 [4]",
        "settle 2/3 [7,0.25,null]",
        "cut 2/3 [7]",
        'answered 2/3 ["model-response"]',
        'event 2/3 [{"kind":"proxy-cap","cap":"spend"}]',
        "ended 2/3 []",
      ]);
      // The object looked up for each call, as the gate does.
      expect(lookups).toBe(8);
    }),
  );
});

describe("a call through the proxy", () => {
  it.live(
    "is sent to the provider with the workspace's credential, and settles into the meter row",
    () =>
      Effect.gen(function* () {
        const h = harness();
        const runner = yield* JR.make(h.storage, h.alarm, h.ports);
        yield* runner.start(requestOf("fix"));
        yield* runner.spec(caller);
        const access = yield* runner.access(caller);
        if (access === undefined) throw new Error("no access");
        const sent: Array<{ url: string; key: string | null }> = [];
        const asked: Array<readonly [string, Provider]> = [];
        const writes: Array<Promise<unknown>> = [];
        let read = 0;
        const proxy = Models.make({
          credential: (key, provider) =>
            Effect.sync(() => {
              asked.push([key, provider]);
              return credential;
            }),
          fetch: async (url, init) => {
            sent.push({ url, key: new Headers(init.headers).get("x-api-key") });
            return answered();
          },
          waitUntil: Effect.succeed((p) => void writes.push(p)),
          clock: {
            ...REAL_CLOCK,
            now: () => {
              read += 1;
              return Date.now();
            },
          },
        });
        const props = {
          role: "job",
          key: "fake-runner-key",
          nonce: "1/1",
          host: "models.mergeloop.internal",
          repo: "o/r",
          agent: true,
        } as unknown as Rows.Props;
        const body = JSON.stringify({
          model: access.model,
          max_tokens: 1024,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
        });
        const response = yield* proxy(
          Effect.succeed(JO.proxyCalls(runner)),
          props,
          new Request("http://models.mergeloop.internal/anthropic/v1/messages?beta=true", {
            method: "POST",
            body,
            headers: {
              "content-type": "application/json",
              "content-length": String(text(body).length),
              "x-api-key": access.token,
              "anthropic-version": "2023-06-01",
              "anthropic-beta": "claude-code-20250219",
              accept: "application/json",
              "x-app": "cli",
            },
          }),
        );
        expect(response.status).toBe(200);
        yield* Effect.promise(() => response.text());
        // The record's writes past the answer, given their turn.
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        expect(asked).toEqual([["fake-runner-key", "anthropic"]]);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.key).toBe("fake-provider-key");
        const kept = Meter.keptFor(yield* h.storage.meter, 1);
        expect([kept.requests, kept.responses, kept.inFlight.size]).toEqual([1, 1, 0]);
        expect(kept.spent).toBeGreaterThan(0);
        expect([kept.tokens.input, kept.tokens.output]).toEqual([10, 5]);
        // The proxy's clock and keeping past its answer are the ones given.
        expect(read).toBeGreaterThan(0);
        expect(writes.length).toBeGreaterThan(0);
      }),
  );

  it.effect("for props that name no run, reaches no record, and lets go of the body", () =>
    Effect.gen(function* () {
      let cancelled = false;
      const touched: Array<string> = [];
      const runner = new Proxy(
        {},
        {
          get: (_t, k) => () =>
            Effect.sync(() => {
              touched.push(String(k));
            }),
        },
      ) as Models.Runner;
      const proxy = Models.make({
        credential: () => Effect.succeed(null),
        fetch: () => Promise.reject(new Error("no provider here")),
        waitUntil: Effect.succeed(() => {}),
      });
      const response = yield* proxy(
        Effect.succeed(runner),
        { key: "k", nonce: "none" } as unknown as Rows.Props,
        new Request("http://models.mergeloop.internal/anthropic/v1/messages", {
          method: "POST",
          body: new ReadableStream<Uint8Array>({
            cancel: () => {
              cancelled = true;
            },
          }),
          duplex: "half",
        } as RequestInit),
      );
      expect([response.status, touched]).toEqual([404, []]);
      // Its body let go of, unread.
      yield* Effect.promise(() => new Promise((r) => setTimeout(r, 1)));
      expect(cancelled).toBe(true);
    }),
  );
});

describe("an answer the proxy makes", () => {
  it.effect("for a request already given up, is handed on with no body", () =>
    Effect.gen(function* () {
      const proxy = Models.make({
        credential: () => Effect.succeed(null),
        fetch: () => Promise.reject(new Error("no provider here")),
        waitUntil: Effect.succeed(() => {}),
      });
      const gone = new AbortController();
      gone.abort();
      const runner = {
        proxyAccess: () => Effect.succeed(undefined),
      } as unknown as Models.Runner;
      const response = yield* proxy(
        Effect.succeed(runner),
        { key: "k", nonce: "1/1" } as unknown as Rows.Props,
        new Request("http://models.mergeloop.internal/anthropic/v1/messages", {
          signal: gone.signal,
        }),
      );
      expect(response.body).toBe(null);
    }),
  );

  it("after its request was given up, is let go of; before, handed on whole", async () => {
    const answer = () => {
      const s = { cancelled: false };
      const response = new Response(
        new ReadableStream({
          cancel: () => {
            s.cancelled = true;
          },
        }),
      );
      return { s, response };
    };
    const gone = new AbortController();
    gone.abort();
    const late = answer();
    const handed = Models.handedOn(new Request("http://x", { signal: gone.signal }))(late.response);
    // None of it handed on: a response of the same status, with no body.
    expect([handed === late.response, handed.status, handed.body]).toEqual([false, 200, null]);
    await new Promise((r) => setTimeout(r, 1));
    expect(late.s.cancelled).toBe(true);
    const live = answer();
    expect(Models.handedOn(new Request("http://x"))(live.response)).toBe(live.response);
    await new Promise((r) => setTimeout(r, 1));
    expect(live.s.cancelled).toBe(false);
  });
});

describe("a call the proxy cannot serve", () => {
  it.effect("for a record call that fails, is that failure, never a defect", () =>
    Effect.gen(function* () {
      const proxy = Models.make({
        credential: () => Effect.succeed(credential),
        fetch: () => Promise.reject(new Error("no provider here")),
        waitUntil: Effect.succeed(() => {}),
      });
      const unreachable = new Error("the object could not be reached");
      const runner = {
        proxyAccess: () => Effect.fail(unreachable),
      } as unknown as Models.Runner;
      const exit = yield* Effect.exit(
        proxy(
          Effect.succeed(runner),
          { key: "k", nonce: "1/1" } as unknown as Rows.Props,
          new Request("http://models.mergeloop.internal/anthropic/v1/messages", {
            method: "POST",
            body: "{}",
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasDies(exit.cause)).toBe(false);
        expect(Cause.hasFails(exit.cause)).toBe(true);
      }
    }),
  );
});
