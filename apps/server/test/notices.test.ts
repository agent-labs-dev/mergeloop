// The Api's consumer of the runners' notices: each handed, as its text, to the object of the
// repository it names; acked whatever that object made of it, retried where it was not reached,
// and acked, logged, where it does not decode.
import { describe, expect, it } from "@effect/vitest";
import { Sender } from "@mergeloop/sandbox";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { failureTagOf, onNotice, tagOf } from "../src/Notices.ts";
import { type Noticed, QueueUnavailable, type RepoQueues } from "../src/RepoQueues.ts";

const who = { requesterTag: "queue", installationId: 7, repoId: 70, requesterId: "q/1/1/0" };
const TEXT = Sender.encode({ who, attempt: 2 } as never);

/** A notice, and what was done with it. */
const noticeOf = (body: unknown) => {
  const done: Array<string> = [];
  return {
    done,
    notice: { body, ack: () => void done.push("ack"), retry: () => void done.push("retry") },
  };
};

/** The objects, each notice answered `answer`; what each was handed. */
const queuesOf = (answer: Effect.Effect<Noticed, QueueUnavailable>) => {
  const handed: Array<string> = [];
  const queues = {
    notice: (repoId: number, text: string) =>
      Effect.andThen(
        Effect.sync(() => void handed.push(`${repoId} ${text}`)),
        answer,
      ),
  } as unknown as RepoQueues["Service"];
  return { handed, queues };
};

const logged = <A, E>(e: Effect.Effect<A, E>) => {
  const logs: Array<string> = [];
  return Effect.map(
    e.pipe(
      Effect.provide(
        Logger.layer([Logger.make((l) => void logs.push(Logger.formatLogFmt.log(l)))]),
      ),
    ),
    () => logs,
  );
};

describe("a runner's notice", () => {
  it.effect(
    "goes as its text to its repository's object, and is acked whatever it made of it",
    () =>
      Effect.gen(function* () {
        for (const answer of ["acked", "left", "gone", "dropped", "off"] as const) {
          const q = queuesOf(Effect.succeed(answer));
          const n = noticeOf(TEXT);
          yield* onNotice(q.queues)(n.notice);
          expect(q.handed, answer).toEqual([`70 ${TEXT}`]);
          expect(n.done, answer).toEqual(["ack"]);
        }
      }),
  );

  it.effect("is retried where its object was not reached or its take failed", () =>
    Effect.gen(function* () {
      const q = queuesOf(Effect.fail(new QueueUnavailable({ key: "70", cause: "down" })));
      const n = noticeOf(TEXT);
      const logs = yield* logged(onNotice(q.queues)(n.notice));
      expect(n.done).toEqual(["retry"]);
      expect(logs.join("\n")).toContain("not taken");
      // Its failure's tag, and nothing of what it said.
      expect(logs.join("\n")).toContain("failure=QueueUnavailable");
      expect(logs.join("\n")).not.toContain("down");
    }),
  );

  it("names a failure by its tag alone, never its message", () => {
    expect(tagOf(new QueueUnavailable({ key: "70", cause: "a user's text" }))).toBe(
      "QueueUnavailable",
    );
    for (const e of [new Error("a user's text"), "a user's text", null, { _tag: "a user's text" }])
      expect(tagOf(e)).toBe("untagged");
    expect(failureTagOf(Cause.fail(new QueueUnavailable({ key: "70", cause: "x" })))).toBe(
      "QueueUnavailable",
    );
    expect(failureTagOf(Cause.die("a user's text"))).toBe("defect");
    expect(failureTagOf(Cause.interrupt())).toBe("interrupted");
  });

  it.effect("that does not decode is acked and logged, its object never asked", () =>
    Effect.gen(function* () {
      for (const body of ["not json", JSON.stringify({ attempt: 1 }), 42, null]) {
        const q = queuesOf(Effect.die("not asked"));
        const n = noticeOf(body);
        const logs = yield* logged(onNotice(q.queues)(n.notice));
        expect([q.handed, n.done], String(body)).toEqual([[], ["ack"]]);
        expect(logs.join("\n")).toContain("does not decode");
      }
    }),
  );
});
