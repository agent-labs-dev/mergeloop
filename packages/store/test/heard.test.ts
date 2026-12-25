// What a repo's deliveries left for its queue: kept once, replaced by PR, kind and label under a
// new generation, bounded per kind, pruned, and taken by the queue's read and clear. The caps and
// ages are written as numbers here, not read from the code under test.
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import {
  deliveryKey,
  type Fact,
  Heard,
  type KeptFact,
  REPLIES_BACKOFF_MOST,
  REPLIES_PACE_KEY,
} from "../src/Heard.ts";
import { RepoStore } from "../src/RepoStore.ts";
import { exec, Stores, T0 } from "./support.ts";

const DAY = 86_400_000;
const pushed = (pr: number, head: string): Fact => ({ kind: "pushed", pr, head });
const labeled = (pr: number, label: string): Fact => ({ kind: "labeled", pr, label });

const facts = Effect.flatMap(Heard, (h) => h.facts);
/** The facts without their generations, which only their order says anything of. */
const plain = Effect.map(facts, (fs) => fs.map(({ gen: _, ...f }) => f));
const count = (table: string) =>
  Effect.map(
    exec(`SELECT count(*) AS n FROM ${table}`),
    (rows) => (rows[0] as { n: number } | undefined)?.n ?? -1,
  );

describe("Heard", () => {
  it.effect("keeps each fact with its delivery and time, in the order heard", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d-1", [pushed(5, "a1"), labeled(5, "queue")], T0);
      yield* heard.keep("d-2", [labeled(6, "queue")], T0 + 1);
      expect(yield* plain).toEqual([
        { fact: pushed(5, "a1"), delivery: "d-1", heardAt: T0 },
        { fact: labeled(5, "queue"), delivery: "d-1", heardAt: T0 },
        { fact: labeled(6, "queue"), delivery: "d-2", heardAt: T0 + 1 },
      ]);
      const gens = (yield* facts).map((f) => f.gen);
      expect(gens).toEqual([...gens].sort((a, b) => a - b));
      expect(new Set(gens).size).toBe(3);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("orders facts heard at one time by when they were heard, not by their PR", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d-1", [pushed(9, "a")], T0);
      yield* heard.keep("d-2", [pushed(3, "b")], T0);
      yield* heard.keep("d-3", [pushed(6, "c")], T0);
      expect((yield* facts).map((f) => f.fact.pr)).toEqual([9, 3, 6]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("says a delivery was applied once it is kept, and of no other", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      expect(yield* heard.applied("d-1")).toBe(false);
      yield* heard.keep("d-1", [], T0);
      expect(yield* heard.applied("d-1")).toBe(true);
      expect(yield* heard.applied("d-2")).toBe(false);
      // No id: never applied, never recorded.
      yield* heard.keep("", [pushed(1, "a")], T0);
      expect(yield* heard.applied("")).toBe(false);
      expect(yield* count("heard_deliveries")).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("treats an id past 128 bytes, or holding a NUL, as none", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      const long = "x".repeat(129);
      const atCap = "y".repeat(128);
      expect(deliveryKey(long)).toBe("");
      expect(deliveryKey("a\u0000b")).toBe("");
      expect(deliveryKey(atCap)).toBe(atCap);
      // Multibyte: bytes count, not characters.
      expect(deliveryKey("é".repeat(64))).not.toBe("");
      expect(deliveryKey(`${"é".repeat(64)}x`)).toBe("");
      yield* heard.keep(long, [], T0);
      yield* heard.keep(atCap, [], T0);
      expect(yield* heard.applied(long)).toBe(false);
      expect(yield* heard.applied(atCap)).toBe(true);
      expect(yield* count("heard_deliveries")).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("replaces a PR's fact of a kind and label with a newer one", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d-1", [pushed(5, "a1")], T0);
      yield* heard.keep("d-2", [pushed(5, "a2")], T0 + 5);
      // Another label, another PR: their own.
      yield* heard.keep("d-3", [labeled(5, "q"), labeled(5, "r"), pushed(6, "a1")], T0 + 6);
      expect(yield* plain).toEqual([
        { fact: pushed(5, "a2"), delivery: "d-2", heardAt: T0 + 5 },
        { fact: labeled(5, "q"), delivery: "d-3", heardAt: T0 + 6 },
        { fact: labeled(5, "r"), delivery: "d-3", heardAt: T0 + 6 },
        { fact: pushed(6, "a1"), delivery: "d-3", heardAt: T0 + 6 },
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("gives a fact heard again a new generation, whatever it says", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d-1", [labeled(5, "q")], T0);
      const [first] = yield* facts;
      yield* heard.keep("d-2", [labeled(5, "q")], T0 + 1);
      const [again] = yield* facts;
      expect(again?.gen).toBeGreaterThan(first?.gen ?? Number.POSITIVE_INFINITY);
      expect(again?.delivery).toBe("d-2");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("drops a fact not taken in 30 days, and a delivery past 3 days", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("old", [pushed(1, "a")], T0);
      yield* heard.keep("mid", [pushed(2, "b")], T0 + 3 * DAY);
      // At the edge, both stay.
      yield* heard.keep("edge", [], T0 + 3 * DAY);
      expect(yield* heard.applied("old")).toBe(true);
      yield* heard.keep("next", [], T0 + 3 * DAY + 1);
      expect(yield* heard.applied("old")).toBe(false);
      expect(yield* heard.applied("mid")).toBe(true);
      expect((yield* facts).map((f) => f.fact.pr)).toEqual([1, 2]);
      yield* heard.keep("", [], T0 + 30 * DAY);
      expect((yield* facts).map((f) => f.fact.pr)).toEqual([1, 2]);
      yield* heard.keep("", [], T0 + 30 * DAY + 1);
      expect((yield* facts).map((f) => f.fact.pr)).toEqual([2]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps at most 1,000 facts of each kind and 1,000 deliveries, the newest", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("l", [labeled(1, "q")], T0);
      for (let i = 1; i <= 1003; i++) yield* heard.keep(`d-${i}`, [pushed(i, "h")], T0 + i);
      // A thousand pushes made room only among pushes.
      expect(yield* count("heard_facts")).toBe(1001);
      expect(yield* count("heard_deliveries")).toBe(1000);
      const kept = yield* facts;
      expect(kept[0]?.fact).toEqual(labeled(1, "q"));
      expect(kept[1]?.fact.pr).toBe(4);
      expect(kept.at(-1)?.fact.pr).toBe(1003);
      expect(yield* heard.applied("d-3")).toBe(false);
      expect(yield* heard.applied("d-4")).toBe(true);
      for (let i = 1; i <= 1001; i++) yield* heard.keep("", [labeled(i, "q")], T0 + 2000 + i);
      const labels = (yield* facts).filter((f) => f.fact.kind === "labeled");
      expect(labels.length).toBe(1000);
      expect(labels[0]?.fact.pr).toBe(2);
      expect((yield* facts).filter((f) => f.fact.kind === "pushed").length).toBe(1000);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("past the cap, drops the oldest delivery among those heard at one time", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      for (let i = 1; i <= 1001; i++) yield* heard.keep(`d-${i}`, [], T0);
      expect(yield* heard.applied("d-1")).toBe(false);
      expect(yield* heard.applied("d-2")).toBe(true);
      expect(yield* heard.applied("d-1001")).toBe(true);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("clears only what is still at the generation the queue read", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d-1", [pushed(5, "a1"), labeled(5, "q"), labeled(6, "q")], T0);
      const taken = yield* facts;
      // Heard while the queue worked: PR 5 pushed again, and the label put on PR 6 again.
      yield* heard.keep("d-2", [pushed(5, "a2"), labeled(6, "q")], T0 + 1);
      expect(yield* heard.clear(taken)).toBe(1);
      expect((yield* plain).map((f) => f.fact)).toEqual([pushed(5, "a2"), labeled(6, "q")]);
      expect(yield* heard.clear(taken)).toBe(0);
      expect(yield* heard.clear(yield* facts)).toBe(2);
      expect(yield* facts).toEqual([]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps a re-label heard after the read, and a head that went A, B, A", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d1", [labeled(5, "q"), pushed(6, "A")], T0);
      const taken = yield* facts;
      yield* heard.keep("d2", [labeled(5, "q"), pushed(6, "B")], T0 + 1);
      yield* heard.keep("d3", [pushed(6, "A")], T0 + 2);
      expect(yield* heard.clear(taken)).toBe(0);
      expect((yield* facts).map((f) => f.fact)).toEqual([labeled(5, "q"), pushed(6, "A")]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("clears the generation given, and no older one", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d1", [labeled(5, "q")], T0);
      yield* heard.keep("d2", [labeled(6, "q")], T0 + 1);
      const [older, newer] = yield* facts;
      expect(yield* heard.clear(newer === undefined ? [] : [newer])).toBe(1);
      expect((yield* facts).map((f) => f.gen)).toEqual([older?.gen]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("never hands out a generation twice, though the fact it named is gone", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* heard.keep("d1", [labeled(5, "q")], T0);
      const taken = yield* facts;
      expect(yield* heard.clear(taken)).toBe(1);
      yield* heard.keep("d2", [labeled(5, "q")], T0 + 1);
      // The queue clearing what it read before, again, drops nothing heard since.
      expect(yield* heard.clear(taken)).toBe(0);
      expect((yield* facts).length).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses to clear at a generation that is none", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      const none: KeptFact = { fact: labeled(5, "q"), gen: 0, delivery: "", heardAt: T0 };
      expect((yield* Effect.flip(heard.clear([none])))._tag).toBe("StoreError");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps all of a delivery or none: a refused fact keeps nothing of it", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      const refused = [
        [pushed(5, "a"), pushed(0, "a")],
        [pushed(5, "a"), pushed(1.5, "a")],
        [pushed(5, "a"), labeled(5, "l".repeat(1025))],
        [pushed(5, "a"), pushed(6, "h".repeat(257))],
      ] as const;
      for (const fs of refused) {
        const failed = yield* Effect.flip(heard.keep("d-x", fs, T0));
        expect(failed._tag).toBe("StoreError");
      }
      yield* Effect.flip(heard.keep("d-x", [], -1));
      expect(yield* facts).toEqual([]);
      expect(yield* heard.applied("d-x")).toBe(false);
      // At the caps, kept.
      yield* heard.keep("d-y", [labeled(1, "l".repeat(1024)), pushed(1, "h".repeat(256))], T0);
      expect((yield* facts).length).toBe(2);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps a delivery whole or not at all when the database refuses a part of it", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* exec(`CREATE TRIGGER refuse_666 BEFORE INSERT ON heard_facts WHEN NEW.pr = 666
        BEGIN SELECT RAISE(ABORT, 'refused'); END`);
      const failed = yield* Effect.flip(heard.keep("d-1", [pushed(5, "a"), pushed(666, "b")], T0));
      expect(failed._tag).toBe("StoreError");
      expect(yield* facts).toEqual([]);
      expect(yield* heard.applied("d-1")).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("rolls a keep back with the transaction it runs in", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      const store = yield* RepoStore;
      yield* store
        .transaction(
          Effect.andThen(heard.keep("d-1", [pushed(5, "a")], T0), Effect.fail("evicted" as const)),
        )
        .pipe(Effect.ignore);
      expect(yield* facts).toEqual([]);
      expect(yield* heard.applied("d-1")).toBe(false);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a person's word on a PR, kept for the agent's review", () => {
  const approved = (pr: number, by: string, commit: string): Fact => ({
    kind: "approved",
    pr,
    by,
    commit,
  });
  const asked = (pr: number, by: string, commit: string, note: string): Fact => ({
    kind: "changes_requested",
    pr,
    by,
    commit,
    note,
  });
  const thread = (pr: number, by: string): Fact => ({ kind: "thread", pr, by });
  const said = (pr: number, by: string): Fact => ({ kind: "said", pr, by });
  const ofKind = {
    approved: (pr: number, by: string) => approved(pr, by, "c"),
    changes_requested: (pr: number, by: string) => asked(pr, by, "c", "n"),
    thread,
    said,
  } as const;
  const replies = (pr: number) => Effect.flatMap(Heard, (h) => h.replies(pr));
  const all = Effect.flatMap(Heard, (h) => h.all);
  /** A review of PR `pr` here, in `status`: one that asks a human, unless told. */
  const reviewed = (pr: number, status = "asks", head = "h") =>
    exec(
      "INSERT INTO reviews (number, head_sha, status, created_at, updated_at) VALUES (?, ?, ?, 0, 0)",
      pr,
      head,
      status,
    );

  it.effect(
    "keeps each kind, with who, the commit and the note, read by its PR apart from the queue's",
    () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        yield* reviewed(5);
        yield* reviewed(6);
        yield* heard.keep("d-1", [pushed(5, "a1")], T0);
        yield* heard.keep("d-2", [approved(5, "ann", "c1")], T0 + 1);
        yield* heard.keep("d-3", [asked(5, "bo", "c1", "rename it")], T0 + 2);
        yield* heard.keep("d-4", [thread(5, "cy"), said(6, "di")], T0 + 3);
        expect((yield* replies(5)).map((r) => [r.fact, r.delivery, r.heardAt])).toEqual([
          [approved(5, "ann", "c1"), "d-2", T0 + 1],
          [asked(5, "bo", "c1", "rename it"), "d-3", T0 + 2],
          [thread(5, "cy"), "d-4", T0 + 3],
        ]);
        expect((yield* replies(6)).map((r) => r.fact)).toEqual([said(6, "di")]);
        expect(yield* replies(7)).toEqual([]);
        // The queue reads its own facts only; everything heard is there for a view.
        expect((yield* facts).map((f) => f.fact)).toEqual([pushed(5, "a1")]);
        expect((yield* all).map((f) => f.fact.kind)).toEqual([
          "pushed",
          "approved",
          "changes_requested",
          "thread",
          "said",
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "keeps a reply in a thread only for a PR whose latest review asks, failed or sent back",
    () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        const states = ["pending", "running", "asks", "failed", "approved", "changes", "stale"];
        for (const [i, status] of states.entries()) yield* reviewed(10 + i, status);
        yield* heard.keep("d-1", [pushed(4, "h"), thread(4, "ann"), said(4, "ann")], T0);
        for (const [i] of states.entries()) yield* heard.keep("", [thread(10 + i, "bo")], T0 + 1);
        expect(yield* replies(4)).toEqual([]);
        expect((yield* all).map((f) => f.fact)).toEqual([
          pushed(4, "h"),
          thread(12, "bo"),
          thread(13, "bo"),
          thread(15, "bo"),
        ]);
        expect(yield* heard.applied("d-1")).toBe(true);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "keeps a review of the PR, or something said, only while the latest review asks or failed",
    () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        const states = ["pending", "running", "asks", "failed", "approved", "changes", "stale"];
        for (const [i, status] of states.entries()) yield* reviewed(30 + i, status);
        for (const [i] of states.entries())
          yield* heard.keep(
            "",
            [said(30 + i, "bo"), approved(30 + i, "bo", "c"), asked(30 + i, "cy", "c", "n")],
            T0,
          );
        expect((yield* all).map((f) => [f.fact.pr, f.fact.kind])).toEqual([
          [32, "said"],
          [32, "approved"],
          [32, "changes_requested"],
          [33, "said"],
          [33, "approved"],
          [33, "changes_requested"],
        ]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("reads the PR's latest review alone, whatever an earlier one was", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      // Asked once, answered since: nothing more to answer.
      yield* reviewed(20, "asks", "h1");
      yield* reviewed(20, "approved", "h2");
      // Approved once, asking now.
      yield* reviewed(21, "approved", "h1");
      yield* reviewed(21, "asks", "h2");
      yield* heard.keep("", [said(20, "ann"), said(21, "ann")], T0);
      expect((yield* all).map((f) => f.fact)).toEqual([said(21, "ann")]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps one of a kind per PR and person, the latest, and one person's kinds apart", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* reviewed(5);
      yield* heard.keep("d-1", [approved(5, "ann", "c1")], T0);
      yield* heard.keep("d-2", [approved(5, "bo", "c1")], T0 + 1);
      yield* heard.keep("d-3", [approved(5, "ann", "c2")], T0 + 2);
      yield* heard.keep("d-4", [thread(5, "ann")], T0 + 3);
      expect((yield* replies(5)).map((r) => r.fact)).toEqual([
        approved(5, "bo", "c1"),
        approved(5, "ann", "c2"),
        thread(5, "ann"),
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("drops a reply once the review clears it, and not one heard again since", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* reviewed(5);
      yield* heard.keep("d-1", [thread(5, "ann"), said(5, "ann")], T0);
      const read = yield* replies(5);
      yield* heard.keep("d-2", [said(5, "ann")], T0 + 1);
      expect(yield* heard.clear(read)).toBe(1);
      expect((yield* replies(5)).map((r) => [r.fact, r.delivery])).toEqual([
        [said(5, "ann"), "d-2"],
      ]);
    }).pipe(Effect.provide(Stores)),
  );

  for (const kind of ["approved", "changes_requested", "thread", "said"] as const) {
    it.effect(`keeps at most 50 of ${kind} on a PR, its oldest dropped, and no other PR's`, () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        yield* reviewed(5);
        yield* reviewed(6);
        yield* heard.keep("", [ofKind[kind](6, "p0"), pushed(5, "h")], T0);
        for (let i = 1; i <= 51; i++) yield* heard.keep("", [ofKind[kind](5, `p${i}`)], T0 + i);
        const on5 = (yield* replies(5)).map((r) => r.fact);
        expect(on5).toEqual(Array.from({ length: 50 }, (_, i) => ofKind[kind](5, `p${i + 2}`)));
        expect((yield* replies(6)).map((r) => r.fact)).toEqual([ofKind[kind](6, "p0")]);
        expect((yield* facts).map((f) => f.fact)).toEqual([pushed(5, "h")]);
      }).pipe(Effect.provide(Stores)),
    );

    it.effect(`keeps at most 1,000 of ${kind} in all, the oldest dropped first`, () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        yield* heard.keep("p", [pushed(1, "h")], T0);
        for (let pr = 1; pr <= 21; pr++) {
          yield* reviewed(pr);
          const people = Array.from({ length: 50 }, (_, i) => ofKind[kind](pr, `p${i}`));
          yield* heard.keep("", people, T0 + pr);
        }
        const kept = (yield* all).filter((f) => f.fact.kind === kind);
        expect(kept.length).toBe(1000);
        // The first PR's 50 went, every later PR's kept whole.
        expect(new Set(kept.map((f) => f.fact.pr)).has(1)).toBe(false);
        expect((yield* replies(2)).length).toBe(50);
        expect((yield* facts).map((f) => f.fact)).toEqual([pushed(1, "h")]);
      }).pipe(Effect.provide(Stores)),
    );
  }

  /** The statements `self` makes, each as its text and its parameters. */
  const recorded = <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const made: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* Effect.provideService(self, Statement.CurrentTransformer, (st) =>
        Effect.sync(() => {
          const [text, params] = st.compile();
          made.push([text.replace(/\s+/g, " ").trim(), params]);
          return st;
        }),
      );
      return made;
    });

  it.effect("keeps the queue's facts by the statements it made before replies were kept", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* reviewed(5);
      const made = yield* recorded(heard.keep("d-1", [pushed(5, "a")], T0));
      expect(made.map(([text]) => text)).toEqual([
        "INSERT INTO heard_deliveries (delivery, heard_at) VALUES (?, ?) ON CONFLICT (delivery) DO NOTHING",
        "DELETE FROM heard_facts WHERE pr = ? AND kind = ? AND label = ?",
        "INSERT INTO heard_facts (pr, kind, label, head, delivery, heard_at) VALUES (?, ?, ?, ?, ?, ?)",
        "DELETE FROM heard_facts WHERE heard_at < ?",
        "DELETE FROM heard_facts WHERE gen IN (SELECT gen FROM heard_facts WHERE kind = ? ORDER BY gen DESC LIMIT -1 OFFSET ?)",
        "DELETE FROM heard_facts WHERE gen IN (SELECT gen FROM heard_facts WHERE kind = ? ORDER BY gen DESC LIMIT -1 OFFSET ?)",
        "DELETE FROM heard_deliveries WHERE heard_at < ?",
        "DELETE FROM heard_deliveries WHERE rowid IN (SELECT rowid FROM heard_deliveries ORDER BY heard_at DESC, rowid DESC LIMIT -1 OFFSET ?)",
      ]);
      expect(made.flatMap(([, params]) => params).filter((v) => typeof v === "string")).toEqual([
        "d-1",
        "pushed",
        "",
        "pushed",
        "",
        "a",
        "d-1",
        "pushed",
        "labeled",
      ]);
      // A reply reads whether its PR is reviewed, and prunes its own kind alone of the replies'.
      const replied = yield* recorded(heard.keep("d-2", [said(5, "ann")], T0));
      expect(replied.filter(([text]) => text.includes("FROM reviews")).length).toBe(1);
      expect(
        replied.filter(([text]) => text.includes("WHERE kind = ?")).map(([, params]) => params[0]),
      ).toEqual(["pushed", "labeled", "said"]);
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("names the PRs replied on, the earliest heard first, at most as many as asked", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      for (const pr of [6, 5, 7]) yield* reviewed(pr);
      yield* heard.keep("d-1", [pushed(9, "h"), said(6, "ann")], T0);
      yield* heard.keep("d-2", [thread(5, "ann"), thread(6, "bo")], T0 + 1);
      yield* heard.keep("d-3", [thread(7, "ann")], T0 + 2);
      expect(yield* heard.replied(10)).toEqual([6, 5, 7]);
      expect(yield* heard.replied(2)).toEqual([6, 5]);
      yield* heard.clear(yield* replies(6));
      expect(yield* heard.replied(10)).toEqual([5, 7]);
      for (const limit of [0, -1, 1.5])
        expect((yield* Effect.exit(heard.replied(limit)))._tag, String(limit)).toBe("Failure");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "names them in an order: without the PRs held, those that overran after the rest, as given",
    () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        for (const pr of [4, 5, 6, 7]) yield* reviewed(pr);
        for (const [i, pr] of [4, 5, 6, 7].entries())
          yield* heard.keep(`d-${pr}`, [thread(pr, "ann")], T0 + i);
        expect(yield* heard.replied(10, { held: [], overran: [] })).toEqual([4, 5, 6, 7]);
        expect(yield* heard.replied(10, { held: [5], overran: [6, 4] })).toEqual([7, 6, 4]);
        expect(yield* heard.replied(2, { held: [7], overran: [4] })).toEqual([5, 6]);
        expect(yield* heard.stillReplied([4, 9, 6])).toEqual([4, 6]);
        expect(yield* heard.stillReplied([])).toEqual([]);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("keeps the replies' pace, and reads one that is not a pace as none", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      const store = yield* RepoStore;
      expect(yield* heard.pace).toBeUndefined();
      const pace = { start: T0, spent: 9, hold: T0 + 1, backoff: [{ pr: 4, n: 2, until: T0 + 2 }] };
      yield* heard.setPace(pace);
      expect(yield* heard.pace).toEqual(pace);
      expect(yield* store.meta(REPLIES_PACE_KEY)).toEqual(Option.some(JSON.stringify(pace)));
      for (const text of [
        "{",
        "[]",
        '{"start":-1,"spent":0,"hold":0,"backoff":[]}',
        '{"start":1,"spent":0,"hold":0,"backoff":[{"pr":1}]}',
      ]) {
        yield* store.setMeta(REPLIES_PACE_KEY, text);
        expect(yield* heard.pace, text).toBeUndefined();
      }
    }).pipe(Effect.provide(Stores)),
  );

  it.effect(
    "reads as no pace one whose back-off holds a PR twice, a PR none, a step not whole, or more PRs than replies can be kept for",
    () =>
      Effect.gen(function* () {
        const heard = yield* Heard;
        const store = yield* RepoStore;
        const at = (backoff: ReadonlyArray<object>) =>
          JSON.stringify({ start: T0, spent: 0, hold: 0, backoff });
        const one = (pr: number, n: number) => ({ pr, n, until: T0 });
        for (const text of [
          at([one(4, 1), one(4, 2)]),
          at([one(0, 1)]),
          at([one(4, -1)]),
          at([one(4, 1.5)]),
          at(Array.from({ length: REPLIES_BACKOFF_MOST + 1 }, (_, i) => one(i + 1, 1))),
        ]) {
          yield* store.setMeta(REPLIES_PACE_KEY, text);
          expect(yield* heard.pace, text.slice(0, 80)).toBeUndefined();
        }
        // As many PRs as replies can be kept for, each once: a pace.
        yield* store.setMeta(
          REPLIES_PACE_KEY,
          at(Array.from({ length: REPLIES_BACKOFF_MOST }, (_, i) => one(i + 1, 1))),
        );
        expect((yield* heard.pace)?.backoff.length).toBe(REPLIES_BACKOFF_MOST);
      }).pipe(Effect.provide(Stores)),
  );

  it.effect("drops the replies heard a day ago or longer, and no queue fact", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* reviewed(5);
      yield* heard.keep(
        "d-1",
        [pushed(5, "a"), thread(5, "ann"), approved(5, "cy", "c"), asked(5, "di", "c", "n")],
        T0,
      );
      yield* heard.keep("d-2", [said(5, "bo")], T0 + 1);
      // Just short of a day: none dropped.
      expect(yield* heard.expireReplies(T0 + DAY - 1)).toBe(0);
      // A day on: the first replies, of every kind, not the later one, nor the push.
      expect(yield* heard.expireReplies(T0 + DAY)).toBe(3);
      expect((yield* replies(5)).map((r) => r.fact)).toEqual([said(5, "bo")]);
      expect((yield* facts).map((f) => f.fact)).toEqual([pushed(5, "a")]);
      for (const now of [-1, 1.5])
        expect((yield* Effect.exit(heard.expireReplies(now)))._tag, String(now)).toBe("Failure");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("reads the replies of a PR, and of no PR that is none", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      for (const pr of [0, -1, 1.5])
        expect((yield* Effect.exit(heard.replies(pr as never)))._tag, String(pr)).toBe("Failure");
    }).pipe(Effect.provide(Stores)),
  );

  it.effect("refuses a note past 16,000 bytes, keeping nothing of its delivery", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      yield* reviewed(5);
      const exit = yield* Effect.exit(
        heard.keep("d-1", [pushed(5, "a"), asked(5, "bo", "c", "x".repeat(16_001))], T0),
      );
      expect(exit._tag).toBe("Failure");
      expect([yield* all, yield* heard.applied("d-1")]).toEqual([[], false]);
      yield* heard.keep("d-2", [asked(5, "bo", "c", "x".repeat(16_000))], T0);
      expect((yield* replies(5)).length).toBe(1);
    }).pipe(Effect.provide(Stores)),
  );
});

describe("a fork PR's head when labeled", () => {
  it.effect("is never dropped to make room for facts the queue can read back", () =>
    Effect.gen(function* () {
      const heard = yield* Heard;
      const store = yield* RepoStore;
      yield* store.setLabelHead(5, "q", "a1");
      for (let i = 1; i <= 1001; i++) {
        yield* heard.keep(`p${i}`, [pushed(100 + i, "h"), labeled(100 + i, "q")], T0 + i);
      }
      yield* heard.keep("late", [], T0 + 31 * DAY);
      expect(Option.getOrNull(yield* store.labelHead(5, "q"))).toBe("a1");
    }).pipe(Effect.provide(Stores)),
  );
});
