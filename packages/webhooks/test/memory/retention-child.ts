// Run by `memory.test.ts` in a process of its own: three 10 MB deliveries whose door never answers
// and ignores its interruption. After each 503, what outlives the answer must hold nothing of its
// body. Prints one JSON line: how many bodies are still alive after forced collections.
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { QueueDoor } from "../../src/QueueDoor.ts";
import { recordingRereads } from "../../src/Rereads.ts";
import { BUDGET, receive } from "../../src/receive.ts";
import { sign } from "../../src/signature.ts";
import { WebhookSecret } from "../../src/WebhookSecret.ts";

const gc = (globalThis as { gc?: () => void }).gc;
if (gc === undefined) throw new Error("run with --expose-gc");
const SECRET = "hush";
const BODY = 10 * 1024 * 1024;

const refs: Array<WeakRef<Uint8Array>> = [];
/** The hung doors' callbacks, kept as a pending request keeps its fiber reachable. */
const pending: Array<() => void> = [];
const outcomes: Array<unknown> = [];

/** A body of `BODY` bytes, built outside the heap's strings. */
const body = (): Uint8Array => {
  const head = new TextEncoder().encode(
    '{"action":"labeled","installation":{"id":7},"repository":{"id":42,"full_name":"o/r"},"pad":"',
  );
  const b = new Uint8Array(BODY);
  b.set(head, 0);
  b.fill(0x78, head.length, BODY - 2);
  b[BODY - 2] = 0x22;
  b[BODY - 1] = 0x7d;
  return b;
};

const one = Effect.gen(function* () {
  const entered = yield* Deferred.make<void>();
  const door = Layer.succeed(
    QueueDoor,
    QueueDoor.of({
      deliver: () =>
        Effect.andThen(
          Deferred.succeed(entered, undefined),
          Effect.uninterruptible(
            Effect.callback<void>((resume) => {
              pending.push(() => resume(Effect.void));
            }),
          ),
        ),
    }),
  );
  const layer = Layer.mergeAll(
    door,
    recordingRereads().layer,
    WebhookSecret.layerOf(Option.some(SECRET)),
  );
  // Scoped so nothing here keeps the body once the delivery is answered.
  const fiber = yield* Effect.suspend(() => {
    const b = body();
    refs.push(new WeakRef(b));
    return Effect.flatMap(sign(Redacted.make(SECRET), b), (signature) =>
      Effect.forkChild(
        receive(
          new Headers({ "x-github-event": "pull_request", "x-hub-signature-256": signature }),
          b,
        ).pipe(Effect.provide(layer)),
      ),
    );
  });
  yield* Deferred.await(entered);
  yield* TestClock.adjust(BUDGET);
  outcomes.push(yield* Fiber.join(fiber));
});

await Effect.runPromise(
  Effect.gen(function* () {
    for (let i = 0; i < 3; i++) yield* one;
  }).pipe(Effect.provide(TestClock.layer())),
);

for (let k = 0; k < 5; k++) {
  gc();
  await new Promise((resolve) => setImmediate(resolve));
}
process.stdout.write(
  `${JSON.stringify({ alive: refs.filter((r) => r.deref() !== undefined).length, hung: pending.length, outcomes })}\n`,
);
