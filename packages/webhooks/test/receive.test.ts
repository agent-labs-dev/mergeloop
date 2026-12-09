// `receive`, end to end up to the queue's door: the Rust's router tests of the webhook in
// `crates/web/src/lib.rs` (each names its Rust test), then what the Rust does not have, which
// says so: failures downstream, the workspace's records of installation and repository events,
// tenancy, and replays.
import { describe, expect, it } from "@effect/vitest";
import { GITHUB_APP, Scope, Vault } from "@mergeloop/vault";
import { isOn, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import { TestClock } from "effect/testing";
import { exec, Services, T0 } from "../../workspace/test/support.ts";
import { QueueDoor, recordingDoor } from "../src/QueueDoor.ts";
import {
  DOOR_TIMEOUT,
  FORGET_CHUNK,
  MAX_BODY_BYTES,
  MAX_FORGET_CALLS,
  receive,
} from "../src/receive.ts";
import { sign } from "../src/signature.ts";
import { MAX_REMOVED } from "../src/table.ts";
import { WebhookSecret } from "../src/WebhookSecret.ts";
import { BASE, bytes, deliver, headers, repo, SECRET, world } from "./support.ts";

/** The Rust's `DELIVERY`, with the repository's id, which every delivery GitHub sends has. */
const DELIVERY = `{"action":"labeled",${BASE}}`;

const push = (ref: string, commits: string) => `{"ref":"${ref}",${BASE},"commits":[${commits}]}`;
const ADDED = '{"added":[".mergeloop/mergeloop.yml"],"removed":[],"modified":[]}';
const REMOVED = '{"added":[],"removed":[".mergeloop/mergeloop.yml"],"modified":[]}';
const LEGACY_REMOVED = '{"added":[],"removed":[".mergepatrol/mergepatrol.yml"],"modified":[]}';
const MOVED =
  '{"added":[".mergeloop/mergeloop.yml"],"removed":[".mergepatrol/mergepatrol.yml"],"modified":[]}';
const OTHER = '{"added":["a.txt"],"removed":[],"modified":[]}';

/** Every repos row, live or not, as `installation/repo_id name live has_config`. */
const repoRows = exec(
  "SELECT installation_id, repo_id, name, gone_at IS NULL AS live, has_config FROM repos ORDER BY 1, 2",
).pipe(
  Effect.map((rows) =>
    rows.map(
      (r) =>
        `${r.installation_id}/${r.repo_id} ${r.name} ${r.live ? "live" : "gone"} ${r.has_config}`,
    ),
  ),
);

/** The live repos, as `installation/repo_id name`. */
const liveRepos = Effect.map(repoRows, (rows) =>
  rows.filter((r) => r.includes(" live ")).map((r) => r.split(" ").slice(0, 2).join(" ")),
);

const count = (table: string, where: string, ...params: ReadonlyArray<unknown>) =>
  Effect.map(exec(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, ...params), (r) => r[0]?.n);

/** What an installation holds of its own: account, settings, fair use, secrets, live repos. */
const holdings = (installationId: number) =>
  Effect.all([
    count("workspaces", "installation_id = ?", installationId),
    count("workspace_settings", "installation_id = ?", installationId),
    count("fair_use", "installation_id = ?", installationId),
    count("secrets", "scope = ?", `installation:${installationId}`),
    count("repos", "installation_id = ? AND gone_at IS NULL", installationId),
  ]);

/** Installations 7 and 8, each with an account, a setting, fair use, a secret, and repos. */
const seed = Effect.gen(function* () {
  for (const i of [7, 8]) {
    yield* exec(
      "INSERT INTO workspaces (installation_id, account, account_type, avatar_url, updated_at) VALUES (?, ?, 'Organization', '', 0)",
      i,
      `acct${i}`,
    );
    yield* exec(
      "INSERT INTO workspace_settings (installation_id, kind, settings, updated_at) VALUES (?, 'build', '{}', 0)",
      i,
    );
    yield* exec("INSERT INTO fair_use (installation_id, kind, at) VALUES (?, 'pr', 0)", i);
    yield* exec(
      "INSERT INTO secrets (scope, name, nonce, ciphertext, hint, updated_at) VALUES (?, 'k', x'00', x'00', 'h', 0)",
      `installation:${i}`,
    );
  }
  const w = yield* Workspaces;
  yield* w.setHasConfig(7, { repoId: 42, name: repo("o/r") }, true, T0);
  yield* w.setHasConfig(7, { repoId: 43, name: repo("o/s") }, true, T0);
  yield* w.setHasConfig(8, { repoId: 50, name: repo("p/r") }, true, T0);
});

describe("receive, the Rust's tests", () => {
  // Rust: `a_signed_webhook_wakes_its_repo`.
  it.effect("aSignedWebhookWakesItsRepo", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      expect(yield* deliver("pull_request", DELIVERY)).toEqual({ _tag: "Heard", status: 204 });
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

  // Rust: `a_delivery_whose_write_fails_still_wakes_its_repo`. The Rust's write was the fork's
  // label head, which is the queue's now; here it is the config file's, in the workspace.
  it.effect("aDeliveryWhoseWriteFailsStillWakesItsRepo", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      yield* exec("DROP TABLE repo_moves");
      const outcome = yield* deliver("push", push("refs/heads/main", ADDED));
      expect(outcome).toMatchObject({ _tag: "Failed", status: 500 });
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
        { number: 1, label: "mp", head: "s1" },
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

  // Rust: `a_push_of_the_config_file_turns_its_repo_on`.
  it.effect("aPushOfTheConfigFileTurnsItsRepoOn", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      const w = yield* Workspaces;
      const on = Effect.map(w.repos(100, Option.none()), (p) => p.rows.map(isOn));
      const main = (commits: string) => deliver("push", push("refs/heads/main", commits));
      // Another branch, or another file, changes nothing.
      yield* deliver("push", push("refs/heads/topic", ADDED));
      yield* main(OTHER);
      expect(yield* on).toEqual([]);
      yield* main(`${ADDED},${OTHER}`);
      expect(yield* on).toEqual([true]);
      // The file moved from the old path to the new, in one commit or two.
      yield* main(MOVED);
      expect(yield* on).toEqual([true]);
      yield* main(REMOVED);
      yield* main(`${ADDED},${LEGACY_REMOVED}`);
      expect(yield* on).toEqual([true]);
      // Removing one path says nothing of the other.
      yield* main(LEGACY_REMOVED);
      expect(yield* on).toEqual([true]);
      yield* main(`${ADDED},${REMOVED}`);
      expect(yield* on).toEqual([true]);
      // Removing both does.
      yield* main(`${REMOVED},${LEGACY_REMOVED}`);
      expect(yield* on).toEqual([false]);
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
    const { door, layer } = world();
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
      expect(yield* repoRows).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("aSignedBodyThatIsNoJsonIsABadRequest", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      for (const body of ["", "{", '{"a":1,}', `${DELIVERY} x`]) {
        expect(yield* deliver("pull_request", body), body).toEqual({
          _tag: "NotJson",
          status: 400,
        });
      }
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  // Differs from the Rust on purpose: an empty secret is none. GitHub signs nothing without one,
  // and anybody can make an HMAC under the empty key.
  it.effect("anEmptySecretIsNone", () => {
    const { door, layer } = world(Option.some(""));
    return Effect.gen(function* () {
      expect(yield* deliver("pull_request", DELIVERY, "any")).toEqual({
        _tag: "NotSetUp",
        status: 404,
      });
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  // The secret from the vault, as the App's credentials JSON keeps it; and an unreadable one.
  it.effect("theSecretComesFromTheVault", () => {
    const door = recordingDoor();
    const vault = Vault.layerFromKeys(
      Redacted.make("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="),
    );
    const layer = Layer.mergeAll(WebhookSecret.layerVault, door.layer).pipe(
      Layer.provideMerge(vault),
      Layer.provideMerge(Services),
    );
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
    const { door, layer } = world(Option.some(secret));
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
      yield* exec("DROP TABLE repo_moves");
      door.set("take");
      outcomes.push(yield* deliver("push", push("refs/heads/main", ADDED), secret));
      expect(logged.length).toBeGreaterThan(0);
      for (const shown of [...outcomes.map((o) => JSON.stringify(o)), ...logged]) {
        expect(shown).not.toContain(secret);
      }
    }).pipe(Effect.provide(Layer.merge(layer, Logger.layer([capture]))));
  });

  // The queue's door fails: 503, so GitHub shows it failed and the sweep sends it again. The
  // records are written all the same.
  it.effect("aFailedDoorIsAFailedDelivery", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      door.set("fail");
      expect(yield* deliver("push", push("refs/heads/main", ADDED))).toEqual({
        _tag: "QueueUnavailable",
        status: 503,
      });
      expect(yield* liveRepos).toEqual(["7/42 o/r"]);
    }).pipe(Effect.provide(layer));
  });

  // A slow queue is no failed delivery: 202 once `DOOR_TIMEOUT` passes, and not before.
  it.effect("aSlowDoorIsAnsweredInTime", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      door.set("hang");
      const fiber = yield* Effect.forkChild(deliver("pull_request", DELIVERY));
      // The signature is WebCrypto's, a promise: wait until the door is reached.
      while (door.calls() === 0) {
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      }
      yield* TestClock.adjust("2999 millis");
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 millis");
      expect(yield* Fiber.join(fiber)).toEqual({ _tag: "QueueSlow", status: 202 });
      expect(DOOR_TIMEOUT).toBe("3 seconds");
    }).pipe(Effect.provide(layer));
  });

  // A record failed and the door failed: the record's 500 wins, as both send it again.
  it.effect("aFailedRecordWinsOverAFailedDoor", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      yield* exec("DROP TABLE repo_moves");
      door.set("fail");
      expect(yield* deliver("push", push("refs/heads/main", ADDED))).toMatchObject({
        _tag: "Failed",
        status: 500,
      });
    }).pipe(Effect.provide(layer));
  });

  // The records are written before the door is knocked, as the Rust stores before it wakes: the
  // queue, woken by a config push, finds its repo on.
  it.effect("theRecordsAreWrittenBeforeTheDoor", () => {
    const seen: Array<ReadonlyArray<string>> = [];
    const door = Layer.effect(
      QueueDoor,
      Effect.gen(function* () {
        const w = yield* Workspaces;
        return QueueDoor.of({
          deliver: () =>
            Effect.orDie(
              Effect.map(w.repos(10, Option.none()), (p) => {
                seen.push(p.rows.map((r) => `${r.repo}:${isOn(r)}`));
              }),
            ),
        });
      }),
    );
    const layer = Layer.mergeAll(door, WebhookSecret.layerOf(Option.some(SECRET))).pipe(
      Layer.provideMerge(Services),
    );
    return Effect.gen(function* () {
      expect((yield* deliver("push", push("refs/heads/main", ADDED))).status).toBe(204);
      expect(seen).toEqual([["o/r:true"]]);
    }).pipe(Effect.provide(layer));
  });

  // A repository nothing knows of is heard as any other.
  it.effect("anUnknownRepositoryIsHeard", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      const unknown = `{"action":"completed","installation":{"id":99},"repository":{"id":9999,"full_name":"x/y"},"check_run":{"head_sha":"h"}}`;
      expect((yield* deliver("check_run", unknown)).status).toBe(204);
      expect(door.sent.map((m) => [m.installationId, m.repoId])).toEqual([[99, 9999]]);
      expect(yield* repoRows).toEqual([]);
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

describe("receive, the workspace's records", () => {
  it.effect("anUninstallForgetsTheInstallationAndNoOther", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      const deleted = '{"action":"deleted","installation":{"id":7},"sender":{"login":"u"}}';
      expect((yield* deliver("installation", deleted)).status).toBe(204);
      expect(yield* holdings(7)).toEqual([0, 0, 0, 0, 0]);
      expect(yield* holdings(8)).toEqual([1, 1, 1, 1, 1]);
      const after = yield* repoRows;
      // Replayed: the same end state.
      expect((yield* deliver("installation", deleted)).status).toBe(204);
      expect(yield* repoRows).toEqual(after);
      expect(yield* holdings(7)).toEqual([0, 0, 0, 0, 0]);
    }).pipe(Effect.provide(layer));
  });

  // Past its calls, the uninstall answers 500, and the sweep's redelivery goes on.
  it.effect("aLargeUninstallGoesOnInTheRedelivery", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      const rows = FORGET_CHUNK * MAX_FORGET_CALLS + 1;
      yield* exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows})
         INSERT INTO fair_use (installation_id, kind, at) SELECT 7, 'pr', i FROM n`,
      );
      const deleted = '{"action":"deleted","installation":{"id":7}}';
      expect(yield* deliver("installation", deleted)).toMatchObject({
        _tag: "Failed",
        status: 500,
      });
      expect(yield* count("fair_use", "installation_id = 7")).toBe(1);
      expect((yield* deliver("installation", deleted)).status).toBe(204);
      expect(yield* count("fair_use", "installation_id = 7")).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  // Created, suspended, unsuspended: nothing written; and a created replayed after the uninstall
  // brings nothing back.
  it.effect("otherInstallationActionsWriteNothing", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      const before = [yield* repoRows, yield* holdings(7)];
      for (const action of ["created", "suspend", "unsuspend", "new_permissions_accepted"]) {
        const body = `{"action":"${action}","installation":{"id":7,"account":{"login":"o"}},"repositories":[{"id":42,"full_name":"o/r"}]}`;
        expect((yield* deliver("installation", body)).status).toBe(204);
      }
      expect([yield* repoRows, yield* holdings(7)]).toEqual(before);
      yield* deliver("installation", '{"action":"deleted","installation":{"id":7}}');
      const gone = [yield* repoRows, yield* holdings(7)];
      yield* deliver("installation", '{"action":"created","installation":{"id":7}}');
      expect([yield* repoRows, yield* holdings(7)]).toEqual(gone);
    }).pipe(Effect.provide(layer));
  });

  it.effect("repositoriesTakenOutOfTheInstallationAreFormer", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      // 50 is installation 8's: a delivery of installation 7 cannot touch it.
      const removed = `{"action":"removed","installation":{"id":7},"repositories_removed":[{"id":42,"full_name":"o/r"},{"id":50,"full_name":"p/r"}],"repositories_added":[]}`;
      const added = `{"action":"added","installation":{"id":7},"repositories_added":[{"id":42,"full_name":"o/r"}],"repositories_removed":[]}`;
      expect((yield* deliver("installation_repositories", removed)).status).toBe(204);
      expect(yield* liveRepos).toEqual(["7/43 o/s", "8/50 p/r"]);
      const end = yield* repoRows;
      // Replayed, or out of order with an `added`, which writes nothing: the same end state.
      yield* deliver("installation_repositories", removed);
      yield* deliver("installation_repositories", added);
      yield* deliver("installation_repositories", removed);
      expect(yield* repoRows).toEqual(end);
      expect(door.sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("aRemovalOfManyRepositoriesIsBounded", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      const w = yield* Workspaces;
      const ids = Array.from({ length: MAX_REMOVED + 1 }, (_, i) => 1000 + i);
      yield* w.replaceHasConfig(
        7,
        ids.map((id) => ({ repoId: id, name: repo(`o/r${id}`) })),
        T0,
      );
      const list = ids.map((id) => `{"id":${id},"full_name":"o/r${id}"}`).join(",");
      const removed = `{"action":"removed","installation":{"id":7},"repositories_removed":[${list}]}`;
      expect((yield* deliver("installation_repositories", removed)).status).toBe(204);
      expect(yield* liveRepos).toEqual([`7/${1000 + MAX_REMOVED} o/r${1000 + MAX_REMOVED}`]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("aRenameRenamesTheRepositoryOfItsInstallationOnly", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      const renamed = (installation: number, id: number, name: string) =>
        `{"action":"renamed","changes":{"repository":{"name":{"from":"r"}}},"installation":{"id":${installation}},"repository":{"id":${id},"full_name":"${name}"}}`;
      expect((yield* deliver("repository", renamed(7, 42, "o/r2"))).status).toBe(204);
      // Installation 8 has no repo 42 live: its delivery renames nothing of 7's.
      yield* deliver("repository", renamed(8, 42, "evil/r"));
      expect(yield* liveRepos).toEqual(["7/42 o/r2", "7/43 o/s", "8/50 p/r"]);
      const end = yield* repoRows;
      yield* deliver("repository", renamed(7, 42, "o/r2"));
      expect(yield* repoRows).toEqual(end);
      // The queue hears the new name.
      expect(door.sent[0]?.repo.toString()).toBe("o/r2");
    }).pipe(Effect.provide(layer));
  });

  // A rename to a name another live repo of the installation held: that one is a former repo.
  it.effect("aRenameOntoAHeldNameRetiresItsHolder", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      yield* deliver(
        "repository",
        '{"action":"renamed","installation":{"id":7},"repository":{"id":42,"full_name":"o/s"}}',
      );
      expect(yield* liveRepos).toEqual(["7/42 o/s", "8/50 p/r"]);
    }).pipe(Effect.provide(layer));
  });

  // A transfer is heard under the installation it went to: its name there, and nothing of the
  // installation it left, which the delivery does not tie it to.
  it.effect("aTransferIsRecordedUnderTheInstallationItWentTo", () => {
    const { door, layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      const transferred = `{"action":"transferred","changes":{"owner":{"from":{"user":{"login":"o"}}}},"installation":{"id":8},"repository":{"id":42,"full_name":"p/moved"}}`;
      expect((yield* deliver("repository", transferred)).status).toBe(204);
      expect(yield* liveRepos).toEqual(["7/42 o/r", "7/43 o/s", "8/50 p/r"]);
      expect(door.sent.map((m) => [m.installationId, m.repoId, m.repo.toString()])).toEqual([
        [8, 42, "p/moved"],
      ]);
      // Once 8 records the repo, as its first config push does, 7's row is a former one, and a
      // transfer replayed then names it.
      yield* deliver(
        "push",
        `{"ref":"refs/heads/main","installation":{"id":8},"repository":{"id":42,"full_name":"p/moved","default_branch":"main"},"commits":[${ADDED}]}`,
      );
      yield* deliver("repository", transferred.replace("p/moved", "p/moved2"));
      expect(yield* liveRepos).toEqual(["7/43 o/s", "8/42 p/moved2", "8/50 p/r"]);
      const end = yield* repoRows;
      yield* deliver("repository", transferred.replace("p/moved", "p/moved2"));
      expect(yield* repoRows).toEqual(end);
    }).pipe(Effect.provide(layer));
  });

  it.effect("aDeletedRepositoryIsFormer", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      yield* seed;
      const deleted = (installation: number) =>
        `{"action":"deleted","installation":{"id":${installation}},"repository":{"id":42,"full_name":"o/r"}}`;
      // Installation 8's delivery cannot retire 7's repo.
      yield* deliver("repository", deleted(8));
      expect(yield* liveRepos).toEqual(["7/42 o/r", "7/43 o/s", "8/50 p/r"]);
      expect((yield* deliver("repository", deleted(7))).status).toBe(204);
      expect(yield* liveRepos).toEqual(["7/43 o/s", "8/50 p/r"]);
      const end = yield* repoRows;
      yield* deliver("repository", deleted(7));
      expect(yield* repoRows).toEqual(end);
    }).pipe(Effect.provide(layer));
  });

  // A rename and a deletion, in either order: the same live repos. The former row's name is
  // whichever came first: a rename of a former repo changes nothing.
  it.effect("aRenameAndADeletionInEitherOrderLeaveTheSameLiveRepos", () => {
    const run = (first: string, second: string) => {
      const { layer } = world();
      return Effect.gen(function* () {
        yield* seed;
        yield* deliver("repository", first);
        yield* deliver("repository", second);
        return yield* liveRepos;
      }).pipe(Effect.provide(layer));
    };
    const renamed =
      '{"action":"renamed","installation":{"id":7},"repository":{"id":42,"full_name":"o/r2"}}';
    const deleted =
      '{"action":"deleted","installation":{"id":7},"repository":{"id":42,"full_name":"o/r2"}}';
    return Effect.gen(function* () {
      const a = yield* run(renamed, deleted);
      const b = yield* run(deleted, renamed);
      expect(a).toEqual(b);
      expect(a).toEqual(["7/43 o/s", "8/50 p/r"]);
    });
  });

  // A config push replayed: the same end state.
  it.effect("aConfigPushReplayedLeavesTheSameState", () => {
    const { layer } = world();
    return Effect.gen(function* () {
      yield* deliver("push", push("refs/heads/main", ADDED));
      const end = yield* repoRows;
      yield* deliver("push", push("refs/heads/main", ADDED));
      expect(yield* repoRows).toEqual(end);
      expect(end).toEqual(["7/42 o/r live 1"]);
    }).pipe(Effect.provide(layer));
  });
});
