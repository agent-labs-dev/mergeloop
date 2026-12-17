// `receive`, end to end up to the queue's door and the rereads: the Rust's router tests of the
// webhook in `crates/web/src/lib.rs` (each names its Rust test), then what the Rust does not
// have, which says so: the rereads and their replays, failures downstream, the one deadline.
import { describe, expect, it } from "@effect/vitest";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import type * as Supervisor from "effect/Supervisor";
import { TestClock } from "effect/testing";
import { Services } from "../../workspace/test/support.ts";
import { QueueDoor, recordingDoor } from "../src/QueueDoor.ts";
import { Rereads, recordingRereads } from "../src/Rereads.ts";
import { BUDGET, MAX_BODY_BYTES, receive } from "../src/receive.ts";
import { sign } from "../src/signature.ts";
import { WebhookSecret } from "../src/WebhookSecret.ts";
import { BASE, bytes, deliver, headers, SECRET, world } from "./support.ts";

/** The Rust's `DELIVERY`, with the repository's id, which every delivery GitHub sends has. */
const DELIVERY = `{"action":"labeled",${BASE}}`;

const push = (ref: string, commits: string) => `{"ref":"${ref}",${BASE},"commits":[${commits}]}`;
const ADDED = '{"added":[".mergeloop/mergeloop.yml"],"removed":[],"modified":[]}';
const REMOVED = '{"added":[],"removed":[".mergeloop/mergeloop.yml"],"modified":[]}';
const LEGACY_REMOVED = '{"added":[],"removed":[".mergepatrol/mergepatrol.yml"],"modified":[]}';
const MOVED =
  '{"added":[".mergeloop/mergeloop.yml"],"removed":[".mergepatrol/mergepatrol.yml"],"modified":[]}';
const OTHER = '{"added":["a.txt"],"removed":[],"modified":[]}';

const HEARD = { _tag: "Heard", status: 204 } as const;

describe("receive, the Rust's tests", () => {
  // Rust: `a_signed_webhook_wakes_its_repo`.
  it.effect("aSignedWebhookWakesItsRepo", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      expect(yield* deliver("pull_request", DELIVERY)).toEqual(HEARD);
      expect(door.sent.map((m) => [m.installationId, m.repoId, m.repo.toString()])).toEqual([
        [7, 42, "o/r"],
      ]);
      expect(door.sent[0]?.delivery).toBe("d-1");
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_big_delivery_still_wakes_its_repo`. And up to GitHub's cap, not past it.
  it.effect("aBigDeliveryStillWakesItsRepo", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const filler = "x".repeat(3 * 1024 * 1024);
      const big = `{"action":"labeled",${BASE},"filler":"${filler}"}`;
      expect((yield* deliver("pull_request", big)).status).toBe(204);
      const at = (size: number) =>
        `{"action":"labeled",${BASE},"filler":"${"x".repeat(size - DELIVERY.length - 12)}"}`;
      const cap = at(MAX_BODY_BYTES);
      expect(bytes(cap).length).toBe(MAX_BODY_BYTES);
      expect((yield* deliver("pull_request", cap)).status).toBe(204);
      expect((yield* deliver("pull_request", at(MAX_BODY_BYTES + 1))).status).toBe(413);
      expect(door.sent.length).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_delivery_whose_write_fails_still_wakes_its_repo`. Differs on purpose: a delivery
  // writes nothing now; what failing here is the request for a reread, and the answer is 503, so
  // GitHub shows it failed and it comes again.
  it.effect("aDeliveryWhoseWriteFailsStillWakesItsRepo", () => {
    const { door, rereads, layer } = world();
    return Effect.gen(function* () {
      rereads.set("fail");
      const outcome = yield* deliver("push", push("refs/heads/main", ADDED));
      expect(outcome).toEqual({ _tag: "Unavailable", status: 503, what: "rereads" });
      expect(door.sent.length).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `labeling_a_fork_pr_keeps_its_head_then`.
  it.effect("labelingAForkPrKeepsItsHeadThen", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const labeled = (n: number, headRepo: string) =>
        `{"action":"labeled",${BASE},"label":{"name":"mp"},"pull_request":{"number":${n},"head":{"sha":"s${n}","repo":{"full_name":"${headRepo}"}}}}`;
      expect((yield* deliver("pull_request", labeled(1, "fork/r"))).status).toBe(204);
      expect((yield* deliver("pull_request", labeled(2, "o/r"))).status).toBe(204);
      expect(door.sent.map((m) => Option.getOrNull(m.forkLabeled))).toEqual([
        { number: 1, label: "mp", head: "s1", at: Option.none() },
        // A PR from the repo itself needs no pin.
        null,
      ]);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_webhook_marks_what_it_changed_for_the_queue_to_read_again`.
  it.effect("aWebhookMarksWhatItChangedForTheQueueToReadAgain", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      yield* deliver(
        "pull_request",
        `{"action":"edited",${BASE},"pull_request":{"number":3,"head":{"sha":"s","repo":{"full_name":"o/r"}}}}`,
      );
      yield* deliver("push", push("refs/heads/topic", ""));
      yield* deliver("push", push("refs/heads/main", ""));
      expect(door.sent.map((m) => m.changes)).toEqual([
        [
          { kind: "pr", number: 3 },
          { kind: "value", key: "pull:3" },
          { kind: "values_under", prefix: "stack:" },
        ],
        // The repo itself changed only by a push to its default branch.
        [{ kind: "value", key: "ref:topic" }],
        [{ kind: "value", key: "ref:main" }, { kind: "repo" }],
      ]);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_webhook_marks_the_reads_it_changed`.
  it.effect("aWebhookMarksTheReadsItChanged", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const check = `{"action":"completed",${BASE},"check_run":{"head_sha":"abc"}}`;
      expect((yield* deliver("check_run", check)).status).toBe(204);
      yield* deliver("push", push("refs/heads/topic", ""));
      yield* deliver(
        "pull_request",
        `{"action":"synchronize",${BASE},"pull_request":{"number":3,"head":{"sha":"s","repo":{"full_name":"o/r"}}}}`,
      );
      const keys = door.sent.flatMap((m) =>
        m.changes.flatMap((c) =>
          c.kind === "value" ? [c.key] : c.kind === "values_under" ? [`${c.prefix}*`] : [],
        ),
      );
      // The Rust's keys `checks:abc`, `ref:topic`, `stack:4`, `pull:3` marked; `checks:def` not.
      expect(keys).toEqual(["checks:abc", "ref:topic", "pull:3", "stack:*"]);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_push_to_a_pr_tells_the_queue_its_new_head`.
  it.effect("aPushToAPrTellsTheQueueItsNewHead", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const send = (action: string) =>
        deliver(
          "pull_request",
          `{"action":"${action}",${BASE},"pull_request":{"number":3,"head":{"sha":"new"}}}`,
        );
      expect((yield* send("labeled")).status).toBe(204);
      expect((yield* send("synchronize")).status).toBe(204);
      expect(door.sent.flatMap((m) => Option.toArray(m.pushed))).toEqual([
        { number: 3, head: "new" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_push_of_the_config_file_turns_its_repo_on`. Differs on purpose: the Rust wrote
  // `has_config` from the push, as if it were the present; here every push to the default branch
  // asks for the repository to be read again, and the read decides. A push elsewhere asks nothing.
  it.effect("aPushOfTheConfigFileTurnsItsRepoOn", () => {
    const { rereads, layer } = world();
    return Effect.gen(function* () {
      const main = (commits: string) => deliver("push", push("refs/heads/main", commits));
      yield* deliver("push", push("refs/heads/topic", ADDED));
      expect(rereads.calls.length).toBe(0);
      for (const commits of [
        `${ADDED},${OTHER}`,
        OTHER,
        MOVED,
        REMOVED,
        `${ADDED},${LEGACY_REMOVED}`,
        LEGACY_REMOVED,
        `${ADDED},${REMOVED}`,
        `${REMOVED},${LEGACY_REMOVED}`,
      ]) {
        const before = rereads.calls.length;
        expect(yield* main(commits)).toEqual(HEARD);
        expect(rereads.calls.slice(before), commits).toEqual([
          [{ kind: "repository", installationId: 7, repoId: 42 }],
        ]);
      }
      expect([...rereads.asked]).toEqual(["7/42"]);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `a_badly_signed_webhook_wakes_nothing`.
  it.effect("aBadlySignedWebhookWakesNothing", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      expect(yield* deliver("pull_request", DELIVERY, "guess")).toEqual({
        _tag: "BadSignature",
        status: 401,
      });
      expect(yield* receive(headers("pull_request", ""), bytes(DELIVERY))).toEqual({
        _tag: "BadSignature",
        status: 401,
      });
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  // Rust: `without_a_webhook_secret_webhooks_are_off`.
  it.effect("withoutAWebhookSecretWebhooksAreOff", () => {
    const { door, layer } = world(Option.none());
    return Effect.gen(function* () {
      expect(yield* deliver("pull_request", DELIVERY, "any")).toEqual({
        _tag: "NotSetUp",
        status: 404,
      });
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});

describe("receive, not in the Rust", () => {
  // Refused the same way, whatever is wrong with the signature, before anything is read or done.
  it.effect("everyBadSignatureIsRefusedAlikeAndDoesNothing", () => {
    const { door, rereads, layer } = world();
    return Effect.gen(function* () {
      const body = bytes(push("refs/heads/main", ADDED));
      const good = yield* sign(Redacted.make(SECRET), body);
      const forms = [
        undefined,
        "",
        "sha256=",
        good.slice(7),
        `sha256=${"0".repeat(64)}`,
        `${good}0`,
        good.toUpperCase(),
        yield* sign(Redacted.make("guess"), body),
      ];
      for (const f of forms) {
        expect(yield* receive(headers("push", f), body), String(f)).toEqual({
          _tag: "BadSignature",
          status: 401,
        });
      }
      expect(door.sent).toEqual([]);
      expect(rereads.calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("aSignedBodyThatIsNoJsonIsABadRequest", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      for (const body of ["", "{", '{"a":1,}', `${DELIVERY} x`, '{"a":1e309}']) {
        expect(yield* deliver("pull_request", body), body).toEqual({
          _tag: "NotJson",
          status: 400,
        });
      }
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  // Differs from the Rust on purpose: an empty secret is none, refused where the HMAC is made, so
  // whatever layer gives it: GitHub signs nothing without one, and anybody can make an HMAC
  // under the empty key.
  it.effect("anEmptySecretIsNoneWhateverGivesIt", () => {
    const { door, layer } = world(Option.some(""));
    const raw = Layer.succeed(
      WebhookSecret,
      WebhookSecret.of({ get: Effect.succeed(Option.some(Redacted.make(""))) }),
    );
    return Effect.gen(function* () {
      expect(yield* deliver("pull_request", DELIVERY, "any")).toEqual({
        _tag: "NotSetUp",
        status: 404,
      });
      const signature = `sha256=${"0".repeat(64)}`;
      expect(
        yield* receive(headers("pull_request", signature), bytes(DELIVERY)).pipe(
          Effect.provide(raw),
        ),
      ).toEqual({ _tag: "NotSetUp", status: 404 });
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  // The secret from the vault, as the App's credentials JSON keeps it; and an unreadable one.
  it.effect("theSecretComesFromTheVault", () => {
    const door = recordingDoor();
    const vault = Vault.layerFromKeys(
      Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
    );
    const layer = Layer.mergeAll(
      WebhookSecret.layerVault,
      door.layer,
      recordingRereads().layer,
    ).pipe(Layer.provideMerge(vault), Layer.provideMerge(Services));
    return Effect.gen(function* () {
      const v = yield* Vault;
      expect((yield* deliver("pull_request", DELIVERY)).status).toBe(404);
      yield* v.set(Scope.instance, GITHUB_APP, '{"id":1,"webhook_secret":null,"pem":"k"}');
      expect((yield* deliver("pull_request", DELIVERY)).status).toBe(404);
      yield* v.set(Scope.instance, GITHUB_APP, '{"id":1,"webhook_secret":"","pem":"k"}');
      expect((yield* deliver("pull_request", DELIVERY)).status).toBe(404);
      yield* v.set(Scope.instance, GITHUB_APP, `{"id":1,"webhook_secret":"${SECRET}","pem":"k"}`);
      expect((yield* deliver("pull_request", DELIVERY)).status).toBe(204);
      expect((yield* deliver("pull_request", DELIVERY, "other")).status).toBe(401);
      yield* v.set(Scope.instance, GITHUB_APP, "not json");
      const failed = yield* deliver("pull_request", DELIVERY);
      expect(failed).toMatchObject({ _tag: "Failed", status: 500 });
      expect(door.sent.length).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  // Nothing of the secret reaches an outcome or a log, whatever the delivery.
  it.effect("theSecretReachesNoOutcomeAndNoLog", () => {
    const secret = "s3cr3t-0f-the-hook-q9";
    const { door, rereads, layer } = world(Option.some(secret));
    const logged: Array<string> = [];
    const capture = Logger.make((o) => {
      logged.push(JSON.stringify([o.message, o.fiber.getRef(References.CurrentLogAnnotations)]));
    });
    return Effect.gen(function* () {
      const outcomes = [
        yield* deliver("pull_request", DELIVERY, secret),
        yield* deliver("pull_request", DELIVERY, "guess"),
        yield* deliver("pull_request", "{", secret),
      ];
      door.set("fail");
      outcomes.push(yield* deliver("pull_request", DELIVERY, secret));
      door.set("take");
      rereads.set("fail");
      outcomes.push(yield* deliver("push", push("refs/heads/main", ADDED), secret));
      expect(logged.length).toBeGreaterThan(0);
      for (const shown of [...outcomes.map((o) => JSON.stringify(o)), ...logged]) {
        expect(shown).not.toContain(secret);
      }
    }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([capture]))));
  });

  // The queue's door fails: 503, so GitHub shows it failed and the sweep sends it again. The
  // rereads are asked for all the same.
  it.effect("aFailedDoorIsAFailedDelivery", () => {
    const { door, rereads, layer } = world();
    return Effect.gen(function* () {
      door.set("fail");
      expect(yield* deliver("push", push("refs/heads/main", ADDED))).toEqual({
        _tag: "Unavailable",
        status: 503,
        what: "queue",
      });
      expect([...rereads.asked]).toEqual(["7/42"]);
    }).pipe(Effect.provide(layer));
  });

  // One deadline for the whole of `receive`: a door that does not answer, or rereads that do
  // not, or a secret that does not come, answer 503 once `BUDGET` passes, and not before.
  // Differs from the first port, which answered 202 for a slow door: GitHub counts any 2xx as
  // delivered, and `labeled` cannot be read back from GitHub.
  it.effect("aDependencyThatDoesNotAnswerIsAFailedDeliveryAtTheDeadline", () =>
    Effect.gen(function* () {
      for (const which of ["door", "rereads", "secret"] as const) {
        const entered = yield* Deferred.make<void>();
        const hang = Effect.andThen(Deferred.succeed(entered, undefined), Effect.never);
        const layer = Layer.mergeAll(
          which === "door"
            ? Layer.succeed(QueueDoor, QueueDoor.of({ deliver: () => hang }))
            : recordingDoor().layer,
          which === "rereads"
            ? Layer.succeed(Rereads, Rereads.of({ ask: () => hang }))
            : recordingRereads().layer,
          which === "secret"
            ? Layer.succeed(WebhookSecret, WebhookSecret.of({ get: hang }))
            : WebhookSecret.layerOf(Option.some(SECRET)),
        );
        const fiber = yield* Effect.forkChild(
          deliver("push", push("refs/heads/main", ADDED)).pipe(Effect.provide(layer)),
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust("4999 millis");
        expect(fiber.pollUnsafe(), which).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect(yield* Fiber.join(fiber), which).toEqual({
          _tag: "Unavailable",
          status: 503,
          what: "budget",
        });
      }
      expect(Duration.toMillis(BUDGET)).toBe(5000);
    }),
  );

  // A dependency that ignores its interruption (a promise without an abort) cannot hold the
  // answer past the deadline either.
  it.effect("aDependencyThatIgnoresInterruptionCannotHoldTheAnswer", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const stubborn = Effect.andThen(
        Deferred.succeed(entered, undefined),
        Effect.uninterruptible(Effect.never),
      );
      const { rereads } = world();
      const layer = Layer.mergeAll(
        Layer.succeed(QueueDoor, QueueDoor.of({ deliver: () => stubborn })),
        rereads.layer,
        WebhookSecret.layerOf(Option.some(SECRET)),
      );
      const fiber = yield* Effect.forkChild(
        deliver("pull_request", DELIVERY).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(BUDGET);
      expect(yield* Fiber.join(fiber)).toEqual({
        _tag: "Unavailable",
        status: 503,
        what: "budget",
      });
    }),
  );

  // The door and the rereads run side by side: each taking three seconds, the answer comes at
  // three, inside the budget, where one after the other would pass it.
  it.effect("theDoorAndTheRereadsRunSideBySide", () =>
    Effect.gen(function* () {
      const door = yield* Deferred.make<void>();
      const asked = yield* Deferred.make<void>();
      const slow = (entered: Deferred.Deferred<void>) =>
        Effect.andThen(Deferred.succeed(entered, undefined), Effect.sleep("3 seconds"));
      const layer = Layer.mergeAll(
        Layer.succeed(QueueDoor, QueueDoor.of({ deliver: () => slow(door) })),
        Layer.succeed(Rereads, Rereads.of({ ask: () => slow(asked) })),
        WebhookSecret.layerOf(Option.some(SECRET)),
      );
      const fiber = yield* Effect.forkChild(
        deliver("push", push("refs/heads/main", ADDED)).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(door);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(fiber)).toEqual(HEARD);
    }),
  );

  // Rereads that never answer do not keep the door from being knocked.
  it.effect("theDoorIsKnockedWhenTheRereadsHang", () => {
    const { door, rereads, layer } = world();
    return Effect.gen(function* () {
      rereads.set("hang");
      const fiber = yield* Effect.forkChild(deliver("push", push("refs/heads/main", ADDED)));
      while (door.calls() === 0 || rereads.calls.length === 0) yield* Effect.yieldNow;
      yield* TestClock.adjust(BUDGET);
      expect(yield* Fiber.join(fiber)).toEqual({
        _tag: "Unavailable",
        status: 503,
        what: "budget",
      });
      expect(door.sent.length).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  // Interrupting `receive` interrupts its work: nothing runs on behind a caller that went away.
  it.effect("interruptingReceiveInterruptsItsWork", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const layer = Layer.mergeAll(
        Layer.succeed(
          QueueDoor,
          QueueDoor.of({
            deliver: () =>
              Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              ),
          }),
        ),
        recordingRereads().layer,
        WebhookSecret.layerOf(Option.some(SECRET)),
      );
      const fiber = yield* Effect.forkChild(
        deliver("pull_request", DELIVERY).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(entered);
      yield* Fiber.interrupt(fiber);
      yield* Deferred.await(interrupted);
    }),
  );

  // One deadline for all of it: a secret taking three seconds and a door taking three more pass
  // it together, though each alone is within it.
  it.effect("theDeadlineIsOneForEveryStep", () =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      const knocked = yield* Deferred.make<void>();
      const layer = Layer.mergeAll(
        Layer.succeed(
          WebhookSecret,
          WebhookSecret.of({
            get: Effect.andThen(
              Effect.andThen(Deferred.succeed(read, undefined), Effect.sleep("3 seconds")),
              Effect.succeed(Option.some(Redacted.make(SECRET))),
            ),
          }),
        ),
        Layer.succeed(
          QueueDoor,
          QueueDoor.of({
            deliver: () =>
              Effect.andThen(Deferred.succeed(knocked, undefined), Effect.sleep("3 seconds")),
          }),
        ),
        recordingRereads().layer,
      );
      const fiber = yield* Effect.forkChild(
        deliver("pull_request", DELIVERY).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(read);
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(knocked);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({
        _tag: "Unavailable",
        status: 503,
        what: "budget",
      });
    }),
  );

  // The budget is elapsed time, so it runs out though the wall clock stands still: a request
  // whose instant is read once and fixed (as the routes' requests are) still has its deadline.
  it.effect("theDeadlineFiresThoughTheWallClockStandsStill", () =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      const knocked = yield* Deferred.make<void>();
      const layer = Layer.mergeAll(
        Layer.succeed(
          WebhookSecret,
          WebhookSecret.of({
            get: Effect.andThen(
              Effect.andThen(Deferred.succeed(read, undefined), Effect.sleep("3 seconds")),
              Effect.succeed(Option.some(Redacted.make(SECRET))),
            ),
          }),
        ),
        Layer.succeed(
          QueueDoor,
          QueueDoor.of({
            deliver: () =>
              Effect.andThen(Deferred.succeed(knocked, undefined), Effect.sleep("3 seconds")),
          }),
        ),
        recordingRereads().layer,
      );
      const still = Clock.clockWith((under) => {
        const at = under.currentTimeMillisUnsafe();
        const frozen: Clock.Clock = {
          currentTimeMillisUnsafe: () => at,
          currentTimeMillis: Effect.succeed(at),
          currentTimeNanosUnsafe: () => BigInt(at) * 1_000_000n,
          currentTimeNanos: Effect.succeed(BigInt(at) * 1_000_000n),
          monotonicTimeNanosUnsafe: () => under.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: under.monotonicTimeNanos,
          sleep: (duration) => under.sleep(duration),
        };
        return deliver("pull_request", DELIVERY).pipe(
          Effect.provide(layer),
          Effect.provideService(Clock.Clock, frozen),
        );
      });
      const fiber = yield* Effect.forkChild(still);
      yield* Deferred.await(read);
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(knocked);
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(fiber)).toEqual({
        _tag: "Unavailable",
        status: 503,
        what: "budget",
      });
    }),
  );

  // At the deadline the work still running is interrupted, not left to run on.
  it.effect("theWorkIsInterruptedAtTheDeadline", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const layer = Layer.mergeAll(
        Layer.succeed(
          QueueDoor,
          QueueDoor.of({
            deliver: () =>
              Effect.andThen(Deferred.succeed(entered, undefined), Effect.never).pipe(
                Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
              ),
          }),
        ),
        recordingRereads().layer,
        WebhookSecret.layerOf(Option.some(SECRET)),
      );
      const fiber = yield* Effect.forkChild(
        deliver("pull_request", DELIVERY).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(entered);
      yield* TestClock.adjust(BUDGET);
      expect((yield* Fiber.join(fiber)).status).toBe(503);
      yield* Deferred.await(interrupted);
    }),
  );

  // `bounded`, the deadline's own step. With no time left it starts nothing: the secret answers
  // at 4,999 ms, the clock reads 6,000, and the door is never knocked.
  it.effect("withNoTimeLeftTheDoorIsNotKnocked", () =>
    Effect.gen(function* () {
      const read = yield* Deferred.make<void>();
      const { door, layer: base } = world();
      const layer = Layer.merge(
        base,
        Layer.succeed(
          WebhookSecret,
          WebhookSecret.of({
            get: Effect.andThen(
              Effect.andThen(Deferred.succeed(read, undefined), Effect.sleep("4999 millis")),
              Effect.succeed(Option.some(Redacted.make(SECRET))),
            ),
          }),
        ),
      );
      const fiber = yield* Effect.forkChild(
        deliver("pull_request", DELIVERY).pipe(Effect.provide(layer)),
      );
      yield* Deferred.await(read);
      yield* TestClock.adjust("6000 millis");
      expect(yield* Fiber.join(fiber)).toEqual({
        _tag: "Unavailable",
        status: 503,
        what: "budget",
      });
      expect(door.calls()).toBe(0);
    }),
  );

  /**
   * A delivery whose door hangs, watched by a supervisor that counts the fibers alive and may
   * interrupt `receive` at a chosen moment: `"fork"`, as the dispatch's fiber starts; `"timeout"`,
   * as the deadline's sleep wins its race, before the dispatch is stopped.
   */
  const watched = (at: "fork" | "timeout" | "none", door: QueueDoor["Service"]) =>
    Effect.gen(function* () {
      const alive = new Set<unknown>();
      const target: { fiber?: Fiber.Fiber<unknown, unknown>; armed: boolean } = { armed: false };
      const supervisor: Supervisor.Supervisor = {
        onStart: (fiber) => {
          alive.add(fiber);
          if (at === "fork" && target.armed && target.fiber !== undefined) {
            target.armed = false;
            target.fiber.interruptUnsafe();
          }
        },
        onEnd: (fiber, exit) => {
          alive.delete(fiber);
          const none =
            Exit.isSuccess(exit) && Option.isOption(exit.value) && Option.isNone(exit.value);
          if (at === "timeout" && target.armed && none && target.fiber !== undefined) {
            target.armed = false;
            target.fiber.interruptUnsafe();
          }
        },
        onBlock: () => {},
        onUnblock: () => {},
      };
      // The secret answers at once, on its own fiber; the next fiber forked is the dispatch's.
      const secret = Layer.succeed(
        WebhookSecret,
        WebhookSecret.of({
          get: Effect.sync(() => {
            if (at === "fork") target.armed = true;
            return Option.some(Redacted.make(SECRET));
          }),
        }),
      );
      const layer = Layer.mergeAll(
        Layer.succeed(QueueDoor, door),
        recordingRereads().layer,
        secret,
      );
      const body = bytes(DELIVERY);
      const signature = yield* sign(Redacted.make(SECRET), body);
      const fiber = yield* Effect.forkChild(
        receive(headers("pull_request", signature), body).pipe(
          Effect.provide(layer),
          Effect.withSupervisor(supervisor),
        ),
      );
      target.fiber = fiber;
      if (at === "timeout") target.armed = true;
      return { fiber, alive };
    });

  /** A door that ignores its interruption and says whether it was asked to stop. */
  const stubbornDoor = (entered: Deferred.Deferred<void>, asked: { stop: boolean }) =>
    QueueDoor.of({
      deliver: () =>
        Effect.andThen(
          Deferred.succeed(entered, undefined),
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                asked.stop = true;
              }),
            ),
          ),
        ),
    });

  // An interruption of `receive` the moment its dispatch is forked still stops the dispatch.
  it.effect("anInterruptionAsTheDispatchIsForkedStopsIt", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const asked = { stop: false };
      const { fiber } = yield* watched("fork", stubbornDoor(entered, asked));
      const exit = yield* Fiber.await(fiber);
      expect(Exit.hasInterrupts(exit)).toBe(true);
      // The door either never ran, or was asked to stop.
      for (let i = 0; i < 20 && !asked.stop; i++) yield* Effect.yieldNow;
      expect(asked.stop || !(yield* Deferred.isDone(entered))).toBe(true);
    }),
  );

  // An interruption of `receive` as its deadline passes, before the dispatch is stopped, still
  // stops it.
  it.effect("anInterruptionAtTheDeadlineStopsTheDispatch", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const asked = { stop: false };
      const { fiber } = yield* watched("timeout", stubbornDoor(entered, asked));
      yield* Deferred.await(entered);
      yield* TestClock.adjust(BUDGET);
      yield* Fiber.await(fiber);
      for (let i = 0; i < 20 && !asked.stop; i++) yield* Effect.yieldNow;
      expect(asked.stop).toBe(true);
    }),
  );

  // Behind a dependency that ignores its interruption, nothing is left but the work itself (the
  // dispatch's fiber and the door's within it, as door and rereads run side by side): no fiber
  // started at the deadline, to stop it, is left waiting on it.
  it.effect("nothingButTheWorkIsLeftBehindAHungDependency", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const door = QueueDoor.of({
        deliver: () =>
          Effect.andThen(
            Deferred.succeed(entered, undefined),
            Effect.uninterruptible(Effect.never),
          ),
      });
      const { fiber, alive } = yield* watched("none", door);
      yield* Deferred.await(entered);
      const work = new Set(alive);
      yield* TestClock.adjust(BUDGET);
      expect((yield* Fiber.join(fiber)).status).toBe(503);
      for (let i = 0; i < 20; i++) yield* Effect.yieldNow;
      expect([...alive].every((f) => work.has(f))).toBe(true);
      expect(alive.size).toBe(2);
    }),
  );

  // A repository nothing knows of is heard as any other.
  it.effect("anUnknownRepositoryIsHeard", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const unknown = `{"action":"completed","installation":{"id":99},"repository":{"id":9999,"full_name":"x/y"},"check_run":{"head_sha":"h"}}`;
      expect((yield* deliver("check_run", unknown)).status).toBe(204);
      expect(door.sent.map((m) => [m.installationId, m.repoId])).toEqual([[99, 9999]]);
    }).pipe(Effect.provide(layer));
  });

  // The build lane's event reaches no queue, as the Rust returns before its wake.
  it.effect("anIssueReachesNoQueue", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const issue = `{"action":"labeled",${BASE},"issue":{"number":1},"label":{"name":"mergeloop"}}`;
      expect((yield* deliver("issues", issue)).status).toBe(204);
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});

describe("receive's rereads, replayed and out of order", () => {
  /** Each asking delivery, and the request it makes. */
  const ASKING: ReadonlyArray<readonly [string, string, string]> = [
    ["push", push("refs/heads/main", ADDED), "7/42"],
    ["repository", `{"action":"renamed",${BASE}}`, "7/42"],
    ["repository", `{"action":"transferred",${BASE}}`, "7/42"],
    ["repository", `{"action":"deleted",${BASE}}`, "7/42"],
    [
      "installation_repositories",
      '{"action":"added","installation":{"id":7},"repositories_added":[{"id":42}]}',
      "7",
    ],
    [
      "installation_repositories",
      '{"action":"removed","installation":{"id":7},"repositories_removed":[{"id":42}]}',
      "7",
    ],
    ["installation", '{"action":"created","installation":{"id":7}}', "7"],
    ["installation", '{"action":"deleted","installation":{"id":7}}', "7"],
    ["installation", '{"action":"suspend","installation":{"id":7}}', "7"],
    ["installation", '{"action":"unsuspend","installation":{"id":7}}', "7"],
    ["installation", '{"action":"new_permissions_accepted","installation":{"id":7}}', "7"],
  ];

  // Each asks for what it names, and asking again, or in any order, is asking once: the same set.
  // `receive` needs no workspace store: it cannot write a record.
  it.effect("eachAskingDeliveryAsksTheSameReplayedOrReordered", () =>
    Effect.gen(function* () {
      const run = (order: ReadonlyArray<number>) => {
        const { rereads, layer } = world();
        return Effect.gen(function* () {
          for (const i of order) {
            const [event, body] = ASKING[i] as readonly [string, string, string];
            expect(yield* deliver(event, body), `${event} ${body}`).toEqual(HEARD);
          }
          return [...rereads.asked].sort();
        }).pipe(Effect.provide(layer));
      };
      for (let i = 0; i < ASKING.length; i++) {
        const [, , key] = ASKING[i] as readonly [string, string, string];
        expect(yield* run([i]), String(i)).toEqual([key]);
        expect(yield* run([i, i, i]), String(i)).toEqual([key]);
      }
      const all = ASKING.map((_, i) => i);
      const forward = yield* run(all);
      expect(forward).toEqual(["7", "7/42"]);
      expect(yield* run([...all].reverse())).toEqual(forward);
      expect(yield* run([...all, ...all.slice(0, 5)].reverse())).toEqual(forward);
    }),
  );

  // The review's cases, which a write as the present got wrong, now ask the same whatever came
  // before: a stale push of installation 7 after the repository moved to 8, a push after a
  // deletion or an uninstall, an older rename after a newer one.
  it.effect("aStaleDeliveryOnlyAsks", () => {
    const { rereads, door, layer } = world();
    return Effect.gen(function* () {
      yield* deliver(
        "repository",
        `{"action":"transferred","installation":{"id":8},"repository":{"id":42,"full_name":"p/r"}}`,
      );
      yield* deliver("push", push("refs/heads/main", ADDED));
      yield* deliver("repository", `{"action":"deleted",${BASE}}`);
      yield* deliver("installation", '{"action":"deleted","installation":{"id":7}}');
      yield* deliver("push", push("refs/heads/main", ADDED));
      yield* deliver(
        "repository",
        `{"action":"renamed","installation":{"id":7},"repository":{"id":42,"full_name":"o/r3"}}`,
      );
      yield* deliver(
        "repository",
        `{"action":"renamed","installation":{"id":7},"repository":{"id":42,"full_name":"o/r2"}}`,
      );
      expect([...rereads.asked].sort()).toEqual(["7", "7/42", "8/42"]);
      // Each under the installation its delivery names, never another's.
      expect(
        rereads.calls.flat().every((r) => r.installationId === 7 || r.installationId === 8),
      ).toBe(true);
      expect(door.sent.find((m) => m.installationId === 8)?.repo.toString()).toBe("p/r");
    }).pipe(Effect.provide(layer));
  });
});
