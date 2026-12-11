// The webhook's mount, end to end: the walk over the event table, through the real route,
// `receive`, the objects' code on their stores and `Discovered` on SQLite; and each of the
// mount's promises (`src/Webhooks.ts`), with the wrong mounts the walk must reject.
import { readdirSync, readFileSync } from "node:fs";
import * as Store from "@mergeloop/store";
import { MAX_BODY_BYTES } from "@mergeloop/webhooks";
import * as Effect from "effect/Effect";
import { HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TICK_AFTER_MS } from "../src/QueueStore.ts";
import {
  addressedByName,
  answersWithoutDelivering,
  appliesOutsideATransaction,
  asksAfterResponse,
  clearIgnoringGeneration,
  drainBeforeAsks,
} from "./fixtures/wrongMounts.ts";
import { makeWorld, type Options, T0, type World } from "./mount/harness.ts";
import {
  body,
  CASES,
  evictionCases,
  evictionWalk,
  factsWalk,
  TARGETS,
  walk,
} from "./mount/walk.ts";

const withWorld = async <A>(options: Options, f: (world: World) => Promise<A>) => {
  const world = await makeWorld(options);
  try {
    return await f(world);
  } finally {
    await world.dispose();
  }
};

describe("the walk over the event table", () => {
  let world: World;
  beforeAll(async () => {
    world = await makeWorld();
  });
  afterAll(async () => {
    await world.dispose();
  });

  it("covers every row of the table, and more than the fixtures", () => {
    expect(CASES.length).toBeGreaterThan(500);
  });

  it("every delivery leaves what the table says, and nothing else", async () => {
    expect(await walk(world)).toEqual([]);
  }, 120_000);

  it("an object evicted at any statement of its apply ends as if applied once", async () => {
    const cases = evictionCases();
    expect(cases.length).toBeGreaterThan(10);
    expect(await evictionWalk(world, cases)).toEqual([]);
  }, 120_000);
});

describe("the facts walk", () => {
  it(
    "a fact heard after the read survives the clear; a fork's head survives the rest",
    () => withWorld({}, async (w) => expect(await factsWalk(w)).toEqual([])),
    120_000,
  );

  it("rejects a clear that ignores the generation", async () => {
    const breaches = await withWorld({ heard: clearIgnoringGeneration }, factsWalk);
    expect(breaches).toEqual([
      "a label put on again after the read was cleared",
      "a head that went A, B, A after the read was cleared",
    ]);
  }, 120_000);
});

describe("the walk rejects a wrong mount", () => {
  it("one that answers 204 without delivering", async () => {
    const breaches = await withWorld({ webhooks: answersWithoutDelivering }, (w) => walk(w));
    expect(breaches.length).toBeGreaterThan(0);
  }, 120_000);

  it("one that addresses the object by name instead of id", async () => {
    const breaches = await withWorld({ nameOf: addressedByName }, (w) => walk(w));
    expect(breaches.some((b) => b.includes(": objects:"))).toBe(true);
  }, 120_000);

  it("one that asks after the response instead of before it", async () => {
    const breaches = await withWorld({ webhooks: asksAfterResponse }, (w) => walk(w));
    expect(breaches.some((b) => b.includes(": asks:"))).toBe(true);
  }, 120_000);

  it("one that starts the drain before the asks are kept", async () => {
    const breaches = await withWorld({ webhooks: drainBeforeAsks }, (w) => walk(w));
    expect(breaches.some((b) => b.includes(": asks when work after it started:"))).toBe(true);
  }, 120_000);

  it("one that applies a message outside a transaction", async () => {
    const breaches = await withWorld({ apply: appliesOutsideATransaction }, async (w) => {
      expect(await walk(w)).toEqual([]);
      return evictionWalk(w, evictionCases());
    });
    expect(breaches.length).toBeGreaterThan(0);
  }, 120_000);
});

const [A, B] = TARGETS;
/** A push to `ref` of `target`: to its default branch, it asks for the repository again. */
const push = (target: (typeof TARGETS)[number], ref = "refs/heads/main") =>
  body("other", target, ref);
const forged = (installation: 7 | 8, of: (typeof TARGETS)[number]) =>
  body("other", { ...of, installation } as (typeof TARGETS)[number], "refs/heads/feature");

describe("one repository's object is never addressed by another's delivery", () => {
  it("each repository's delivery reaches its own object, whatever installation it names", () =>
    withWorld({}, async (w) => {
      expect((await w.post("push", push(A), { delivery: "a" })).status).toBe(204);
      expect((await w.post("push", push(B), { delivery: "b" })).status).toBe(204);
      expect([...w.objects.keys()]).toEqual(["repo:42", "repo:43"]);
      const b = await w.doorOf("repo:43");
      // Repository 42 under installation 8, and 43 under 7: each its own repository's.
      expect((await w.post("push", forged(8, A), { delivery: "c" })).status).toBe(204);
      expect((await w.post("push", forged(7, B), { delivery: "d" })).status).toBe(204);
      expect([...w.objects.keys()]).toEqual(["repo:42", "repo:43"]);
      const a2 = await w.doorOf("repo:42");
      const b2 = await w.doorOf("repo:43");
      expect([a2?.installation, b2?.installation]).toEqual(["8", "7"]);
      expect(a2?.marks.values).toEqual([
        ["ref:feature", 1],
        ["ref:main", 1],
      ]);
      expect(b2?.marks.values).toEqual([["ref:feature", 1], ...(b?.marks.values ?? [])]);
    }));

  it("an object refuses another repository's message", () =>
    withWorld({}, async (w) => {
      await w.post("push", push(A), { delivery: "a" });
      const obj = w.objects.get("repo:42");
      if (obj === undefined) throw new Error("no object");
      const before = await w.doorOf("repo:42");
      const message = {
        delivery: "x",
        repoId: 43,
        repo: { owner: "p", name: "s" },
        installationId: 7,
        changes: [{ kind: "repo" }],
        pushed: null,
        labeled: null,
        forkLabeled: null,
        unlabeled: null,
        labelChanged: [],
      };
      const { applyInTransaction } = await import("./mount/harness.ts");
      const applied = await w.run(applyInTransaction(obj, message));
      expect(applied).toEqual({ outcome: "refused", reason: "the object holds repository 42" });
      expect(await w.doorOf("repo:42")).toEqual(before);
    }));
});

describe("an object's name", () => {
  it("is the repository's id, whole: repositories 42 and 1042 are two objects", () =>
    withWorld({}, async (w) => {
      await w.post("push", push(A, "refs/heads/feature"), { delivery: "a" });
      const far = {
        installation: 7,
        repoId: 1042,
        name: "o/far",
      } as unknown as (typeof TARGETS)[number];
      await w.post("push", push(far, "refs/heads/feature"), { delivery: "b" });
      expect([...w.objects.keys()]).toEqual(["repo:42", "repo:1042"]);
    }));
});

describe("a delivery its object refuses", () => {
  it("still starts the drain for the asks it made", () =>
    withWorld({ nameOf: () => "repo:42" }, async (w) => {
      // Repository 42's object, then repository 43's delivery, misaddressed to it: refused.
      await w.post("push", push(A, "refs/heads/feature"), { delivery: "a" });
      w.seen.background = [];
      const sent = await w.post("push", push(B), { delivery: "b" });
      expect(sent.status).toBe(204);
      expect(w.seen.logs.map((l) => l.message)).toContain(
        "a delivery for another repository refused",
      );
      expect(w.seen.background.map((b) => b.what)).toEqual(["the drain after a delivery"]);
    }));
});

describe("what the door hands the queue", () => {
  it("each fork labelling, with the time GitHub wrote the PR, in the delivery's transaction", () =>
    withWorld({}, async (w) => {
      const fork = (pr: number, label: string, updatedAt?: string) =>
        new TextEncoder().encode(
          JSON.stringify({
            action: "labeled",
            installation: { id: 7 },
            repository: { id: 42, full_name: "o/r", default_branch: "main" },
            pull_request: {
              number: pr,
              state: "open",
              ...(updatedAt === undefined ? {} : { updated_at: updatedAt }),
              head: { sha: `h${pr}`, repo: { full_name: "f/r" } },
            },
            label: { name: label },
          }),
        );
      await w.post("pull_request", fork(9, "b", "2026-12-02T15:49:56Z"), { delivery: "1" });
      await w.post("pull_request", fork(3, "z"), { delivery: "2" });
      // Delivered again: applied once, handed over once.
      await w.post("pull_request", fork(9, "b", "2026-12-02T15:49:56Z"), { delivery: "1" });
      const handed = w.objects.get("repo:42")?.handed ?? [];
      expect(handed.map((m) => Option.getOrNull(m.forkLabeled))).toEqual([
        { number: 9, label: "b", head: "h9", at: Option.some(Date.parse("2026-12-02T15:49:56Z")) },
        { number: 3, label: "z", head: "h3", at: Option.none() },
      ]);
      // The door writes no pin of its own: they are the queue's.
      expect((await w.doorOf("repo:42"))?.forkHeads).toEqual([]);
    }));
});

describe("the route never answers 2xx for work it did not do", () => {
  it("an object that cannot be reached is a 503", () =>
    withWorld({ unreachable: true }, async (w) => {
      expect((await w.post("push", push(A, "refs/heads/feature"))).status).toBe(503);
      // Its asks, which were kept, start the drain after it all the same.
      expect((await w.post("push", push(A))).status).toBe(503);
      expect(await w.asks()).toEqual([[7, 42]]);
    }));

  it("asks that cannot be kept are a 503, and the object's work stands for the redelivery", () =>
    withWorld({}, async (w) => {
      await w.run(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`DROP TABLE reread_asks`));
      expect((await w.post("push", push(A), { delivery: "a" })).status).toBe(503);
      expect(w.seen.background).toEqual([]);
      expect((await w.doorOf("repo:42"))?.marks.repo).toBe(1);
    }));

  it("a duplicate delivery is harmless: the object applies it once", () =>
    withWorld({}, async (w) => {
      const pr = body("labeled", A);
      expect((await w.post("pull_request", pr, { delivery: "a" })).status).toBe(204);
      const once = await w.doorOf("repo:42");
      expect((await w.post("pull_request", pr, { delivery: "a" })).status).toBe(204);
      expect(await w.doorOf("repo:42")).toEqual(once);
      // Without an id it is applied again: its marks count once more, its facts say the same
      // under a new generation, as any new delivery for them.
      expect((await w.post("pull_request", pr)).status).toBe(204);
      const again = await w.doorOf("repo:42");
      expect(again?.facts.map(({ gen: _, delivery: __, ...f }) => f)).toEqual(
        once?.facts.map(({ gen: _, delivery: __, ...f }) => f),
      );
      expect(again?.facts[0]?.gen).toBeGreaterThan(once?.facts[0]?.gen ?? 0);
      expect(again?.marks.prs).toEqual([[5, 2]]);
    }));

  it("work after the response fails without changing the answer, and is logged", () =>
    // The dev App's key is no key: the drain cannot start as the App.
    withWorld({ realDrain: true }, async (w) => {
      const sent = await w.post("push", push(A), { delivery: "a" });
      expect(sent.status).toBe(204);
      expect(w.seen.background.map((b) => b.what)).toEqual(["the drain after a delivery"]);
      w.seen.logs = [];
      for (const b of w.seen.background) await w.run(b.work);
      expect(
        w.seen.logs.map((l) => [l.level, l.message]).filter(([level]) => level === "Error"),
      ).toEqual([["Error", "the drain after a delivery: failed"]]);
    }));

  it("work after the response that dies is logged, and goes no further", () =>
    withWorld({}, async (w) => {
      const { logged } = await import("../src/Webhooks.ts");
      w.seen.logs = [];
      await w.run(logged("a run", Effect.die("boom")));
      await w.run(logged("a run", Effect.fail("no")));
      await w.run(logged("a run", Effect.void));
      expect(w.seen.logs.map((l) => [l.level, l.message])).toEqual([
        ["Error", "a run failed"],
        ["Error", "a run failed"],
      ]);
    }));

  it("the drain after a delivery stops at AFTER_DELIVERY, its lease let go, and says so", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const { devApp } = await import("../src/DevApi.ts");
    const { Drain } = await import("../src/Webhooks.ts");
    const { AFTER_DELIVERY } = await import("../src/Runs.ts");
    const Duration = await import("effect/Duration");
    // GitHub never answers.
    const silent = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.never),
    );
    await withWorld(
      {
        realDrain: true,
        http: silent,
        app: JSON.stringify({ ...devApp("hush"), pem: privateKey }),
      },
      async (w) => {
        await w.run(
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql`INSERT INTO reread_asks (installation, repository, due_at) VALUES (7, 0, 0)`,
          ),
        );
        w.seen.logs = [];
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const ran = w.run(Effect.flatMap(Drain, (d) => d.once));
          // It holds discovery's run 30 seconds, a little over its own limit: not 20 minutes.
          const holding = () =>
            w.run(
              Effect.flatMap(
                SqlClient.SqlClient,
                (sql) => sql<{ held_until: number }>`SELECT held_until FROM reread_runs`,
              ),
            );
          // The App's key is imported, and the run holds, in real time: wait for the hold.
          for (let i = 0; i < 2_000 && (await holding()).length === 0; i++) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          expect((await holding()).map((r) => r.held_until)).toEqual([T0 + 30_000]);
          // One at a time in an isolate: a second, while the first runs, starts none.
          await w.run(Effect.flatMap(Drain, (d) => d.once));
          expect(w.seen.logs.map((l) => l.message)).toContain(
            "a drain after a delivery is running already",
          );
          await vi.advanceTimersByTimeAsync(Duration.toMillis(AFTER_DELIVERY) - 1_000);
          expect(w.seen.logs.map((l) => l.message)).not.toContain(
            "the drain after a delivery: stopped at its time limit",
          );
          await vi.advanceTimersByTimeAsync(2_000);
          await ran;
        } finally {
          vi.useRealTimers();
        }
        expect(w.seen.logs.map((l) => l.message)).toContain(
          "the drain after a delivery: stopped at its time limit",
        );
        // It held the lease, and let it go as it stopped: the cron's next run is not kept out.
        const held = await w.run(
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql<{ holder: string; held_until: number }>`SELECT holder, held_until
              FROM reread_runs`,
          ),
        );
        expect(held.map((r) => ({ ...r }))).toEqual([{ holder: "", held_until: 0 }]);
        // Once it ended, the next delivery's starts again: it holds the run anew.
        w.seen.logs = [];
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const again = w.run(Effect.flatMap(Drain, (d) => d.once));
          const holder = () =>
            w.run(
              Effect.flatMap(
                SqlClient.SqlClient,
                (sql) => sql<{ holder: string }>`SELECT holder FROM reread_runs`,
              ),
            );
          for (let i = 0; i < 2_000 && (await holder())[0]?.holder === ""; i++) {
            await new Promise((resolve) => setImmediate(resolve));
          }
          expect((await holder())[0]?.holder).not.toBe("");
          await vi.advanceTimersByTimeAsync(Duration.toMillis(AFTER_DELIVERY) + 1_000);
          await again;
        } finally {
          vi.useRealTimers();
        }
      },
    );
  }, 60_000);

  it("without an App, the drain after a delivery does nothing, and says so", () =>
    withWorld({ realDrain: true, app: null }, async (w) => {
      // No App: no webhook secret either, so nothing is heard; the drain is run by hand.
      expect((await w.post("push", push(A))).status).toBe(404);
      const { Drain } = await import("../src/Webhooks.ts");
      w.seen.logs = [];
      await w.run(Effect.flatMap(Drain, (d) => d.once));
      expect(w.seen.logs.map((l) => l.message)).toContain("no GitHub App yet: nothing to run");
    }));
});

describe("nothing unauthenticated costs more than a signature check", () => {
  const bad = `sha256=${"0".repeat(64)}`;

  it("a 25 MiB body with a bad signature costs the secret's read and one HMAC", () =>
    withWorld({}, async (w) => {
      await w.reset();
      await w.run(
        Effect.flatMap(
          Effect.promise(() => import("@mergeloop/vault")),
          ({ GITHUB_APP, Scope, Vault }) =>
            Effect.flatMap(Vault, (v) => v.get(Scope.instance, GITHUB_APP)),
        ),
      );
      const secretRead = w.seen.d1Statements;
      expect(secretRead).toBeGreaterThan(0);
      await w.reset();
      // The vault's own reads use WebCrypto too: what counts is the HMACs over the body.
      const sign = vi.spyOn(crypto.subtle, "sign");
      try {
        const big = new Uint8Array(MAX_BODY_BYTES).fill(0x20);
        const sent = await w.post("push", big, { signature: bad, delivery: "a" });
        expect(sent.status).toBe(401);
        const overBody = sign.mock.calls.filter(
          ([, , data]) => (data as ArrayBufferView).byteLength === MAX_BODY_BYTES,
        );
        expect(overBody.length).toBe(1);
      } finally {
        sign.mockRestore();
      }
      expect(w.seen.delivered).toEqual([]);
      expect(w.seen.d1Writes).toBe(0);
      expect(w.seen.d1Statements).toBe(secretRead);
      expect(w.seen.background).toEqual([]);
    }));

  it("a deployment with no webhook secret computes nothing, reaches nothing", () =>
    withWorld({ app: null }, async (w) => {
      await w.reset();
      const sign = vi.spyOn(crypto.subtle, "sign");
      try {
        const raw = push(A);
        expect((await w.post("push", raw, { signature: bad })).status).toBe(404);
        expect(sign.mock.calls.filter(([, , data]) => data === raw)).toEqual([]);
      } finally {
        sign.mockRestore();
      }
      expect([w.seen.delivered, w.seen.d1Writes, w.seen.background]).toEqual([[], 0, []]);
    }));

  it("a body past 25 MiB is refused unread, after the secret's one read", () =>
    withWorld({}, async (w) => {
      await w.reset();
      const sign = vi.spyOn(crypto.subtle, "sign");
      try {
        const big = new Uint8Array(MAX_BODY_BYTES + 1).fill(0x20);
        expect((await w.post("push", big, { signature: bad })).status).toBe(413);
        expect(sign).not.toHaveBeenCalled();
      } finally {
        sign.mockRestore();
      }
      expect([w.seen.d1Writes, w.seen.delivered, w.seen.background]).toEqual([0, [], []]);
    }));

  it("a signed body of exactly 25 MiB is heard", () =>
    withWorld({}, async (w) => {
      const json = new TextDecoder().decode(push(A, "refs/heads/feature"));
      const filler = " ".repeat(MAX_BODY_BYTES - new TextEncoder().encode(json).length);
      const exact = new TextEncoder().encode(`${json}${filler}`);
      expect(exact.length).toBe(MAX_BODY_BYTES);
      expect((await w.post("push", exact, { delivery: "a" })).status).toBe(204);
      expect((await w.doorOf("repo:42"))?.marks.values).toEqual([["ref:feature", 1]]);
    }));
});

describe("the object's alarm after a message", () => {
  it("an earlier pending alarm stands; a later one is brought forward to the wake", () =>
    withWorld({}, async (w) => {
      await w.post("push", push(A, "refs/heads/feature"), { delivery: "a" });
      const obj = w.objects.get("repo:42");
      if (obj === undefined) throw new Error("no object");
      // A queue holds it: its key set, as the queue sets it.
      await w.run(
        Effect.flatMap(Store.RepoStore, (st) => st.setMeta("queue.key", "repo:42")).pipe(
          Effect.provide(obj.context),
        ),
      );
      await w.run(obj.alarm.set(T0 + 10));
      await w.post("push", push(A, "refs/heads/other"), { delivery: "b" });
      expect((await w.doorOf("repo:42"))?.alarmAt).toBe(T0 + 10);
      await w.run(obj.alarm.set(T0 + 60_000));
      await w.post("push", push(A, "refs/heads/third"), { delivery: "c" });
      expect((await w.doorOf("repo:42"))?.alarmAt).toBe(T0 + TICK_AFTER_MS);
    }));
});

describe("one instant per request", () => {
  it("the asks and the object's work are at the instant the request first read", () =>
    withWorld({ ticking: true }, async (w) => {
      await w.post("push", push(A), { delivery: "a" });
      const due = await w.run(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ due_at: number }>`SELECT due_at FROM reread_asks`,
        ),
      );
      const view = await w.doorOf("repo:42");
      expect(due.map((r) => r.due_at)).toEqual([view?.wokeAt]);
    }));
});

describe("the rest of the webhooks' routes", () => {
  // The group is one port: GitHub's route is the mount's, Stripe's is `@mergeloop/handlers`'.
  // With billing off it answers as the Rust does, not 501.
  it("Stripe's webhook is the handlers' beside GitHub's: billing off, 404", () =>
    withWorld({}, async (w) => {
      const res = await w.handler(new Request("http://test/webhooks/stripe", { method: "POST" }));
      expect([res.status, await res.text()]).toEqual([404, "billing is off"]);
    }));
});

describe("time", () => {
  it("nothing of the mount reads Date.now()", () => {
    const dir = new URL("../src/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      expect([f, readFileSync(new URL(f, dir), "utf8").includes("Date.now(")]).toEqual([f, false]);
    }
  });
});

describe("the object takes every signed delivery for its repository", () => {
  it("after a transfer or a reinstall, under the new installation, and keeps it as information", () =>
    withWorld({}, async (w) => {
      // Installed on an attacker's account, pushed once, then transferred to the victim's.
      expect((await w.post("push", forged(8, A), { delivery: "a" })).status).toBe(204);
      expect((await w.post("push", push(A, "refs/heads/next"), { delivery: "b" })).status).toBe(
        204,
      );
      const view = await w.doorOf("repo:42");
      expect(view?.installation).toBe("7");
      expect(view?.marks.values).toEqual([
        ["ref:feature", 1],
        ["ref:next", 1],
      ]);
      expect(w.seen.logs.filter((l) => l.message.includes("refused"))).toEqual([]);
    }));
});

describe("nothing a delivery leaves expires", () => {
  it("a delivery to an object no queue holds sets no expiry, and arms no alarm", () =>
    withWorld({}, async (w) => {
      await w.post("push", push(A, "refs/heads/feature"), { delivery: "a" });
      const obj = w.objects.get("repo:42");
      if (obj === undefined) throw new Error("no object");
      const keys = await w.run(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ key: string }>`SELECT key FROM meta ORDER BY key`,
        ).pipe(Effect.provide(obj.context)),
      );
      expect(keys.map((k) => k.key)).toEqual([
        "door.installation",
        "door.repo",
        "door.repo_id",
        "queue.woke_at",
      ]);
      expect((await w.doorOf("repo:42"))?.alarmAt).toBe(null);
    }));
});
