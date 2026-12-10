// Every write's whole record checked as one, every list a page: typed failures, never raw ones.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import type { StoreError } from "@mergeloop/store/errors";
import { Scope, SecretRows } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Statement from "effect/sql/Statement";
import { Billing } from "../src/Billing.ts";
import { everything, History } from "../src/History.ts";
import { MAX_VALUE_BYTES, REST, rowOverhead, TABLES, type Table } from "../src/internal.ts";
import { MAX_DELIVERIES, Redeliveries } from "../src/Redeliveries.ts";
import { type Session, Sessions } from "../src/Sessions.ts";
import { CONFIG_ERROR_CAP, Workspaces } from "../src/Workspaces.ts";
import { name } from "./fixtures.ts";
import { Db, exec, Services, T0 } from "./support.ts";

const big = "x".repeat(MAX_VALUE_BYTES);

const typed = <A>(self: Effect.Effect<A, StoreError | { readonly _tag: string }>) =>
  Effect.map(Effect.flip(self), (e) => e._tag);

describe("caps", () => {
  it.effect("eachTablesCapsLeaveItsRestRoomAndNameEveryColumn", () =>
    Effect.gen(function* () {
      for (const [table, caps] of Object.entries(TABLES)) {
        const finite = Object.values(caps as Record<string, number>).filter((c) => c !== REST);
        const bounded = rowOverhead(table as Table) + finite.reduce((n, c) => n + c, 0);
        expect(bounded, table).toBeLessThan(MAX_VALUE_BYTES / 2);
        const columns = yield* exec("SELECT name FROM pragma_table_info(?) ORDER BY cid", table);
        expect(
          columns.map((c) => c.name),
          table,
        ).toEqual(Object.keys(caps));
      }
      const tables = yield* exec(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'migrations'",
      );
      expect(tables.map((t) => t.name).sort()).toEqual(Object.keys(TABLES).sort());
    }).pipe(Effect.provide(Db)),
  );

  it.effect("everyWriteFailsTypedPastItsCaps", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const s = yield* Sessions;
      const b = yield* Billing;
      const r = yield* Redeliveries;
      const setup: Session = {
        kind: { _tag: "Setup" },
        expiresAt: 10,
        checkedAt: 0,
        github: Option.none(),
      };
      yield* w.setHasConfig(1, { repoId: 1, name: name("o/a") }, true, T0);
      yield* s.create("t", setup);
      const sub = {
        customer: "c",
        id: "s",
        item: "i",
        status: "active",
        quantity: 1,
        trialEnd: Option.none(),
      };
      const calls: ReadonlyArray<Effect.Effect<unknown, StoreError>> = [
        s.create("x".repeat(129), setup),
        s.create("t2", {
          ...setup,
          kind: { _tag: "User", login: "a", avatarUrl: big, installations: [] },
        }),
        s.update("x".repeat(129), setup),
        s.update("t", {
          ...setup,
          github: Option.some({ nonce: Uint8Array.of(1), ciphertext: new Uint8Array(70_000) }),
        }),
        b.setSubscription(1, { ...sub, status: big }),
        b.setSubscription(1, { ...sub, trialEnd: Option.some(-1) }),
        b.addSeat(1, big, 0),
        b.addSeat(1, "a", 0.5),
        b.addSeat(-1, "a", 0),
        w.setRepoRead(
          1,
          1,
          true,
          Array.from({ length: 1000 }, () => ({
            task: "fix" as const,
            provider: "anthropic" as const,
          })),
        ),
        w.rename(1, { repoId: 1, name: new RepoName({ owner: "o", name: "n".repeat(2000) }) }, T0),
        r.take([{ id: 1, guid: big, delivered: false }], T0, 10),
        r.take(
          Array.from({ length: MAX_DELIVERIES + 1 }, (_, i) => ({
            id: i,
            guid: `g${i}`,
            delivered: false,
          })),
          T0,
          10,
        ),
        r.sent("g", 1, -1),
      ];
      for (const call of calls) expect(yield* typed(call)).toBe("StoreError");
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aConfigErrorIsCutToItsCap", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      yield* w.setHasConfig(1, { repoId: 1, name: name("o/a") }, true, T0);
      yield* w.setConfigError(1, 1, Option.some("é".repeat(CONFIG_ERROR_CAP)));
      const [row] = yield* exec("SELECT length(CAST(config_error AS BLOB)) AS n FROM repos");
      expect(row?.n as number).toBeLessThanOrEqual(CONFIG_ERROR_CAP);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("aSwapTooLargeForTheRowFailsRatherThanLosing", () =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      const at = { scope: Scope.instance, name: "n" };
      yield* rows.put({
        ...at,
        nonce: Uint8Array.of(1),
        ciphertext: Uint8Array.of(2),
        hint: "h",
        keyId: "k",
      });
      const swap = (bytes: number) =>
        rows.replaceCiphertext({
          ...at,
          expectedNonce: Uint8Array.of(1),
          expectedCiphertext: Uint8Array.of(2),
          nonce: Uint8Array.of(3),
          ciphertext: new Uint8Array(bytes),
          keyId: "k",
        });
      // Counted with the hint at its cap: the row can never pass the limit, whatever the hint.
      // Written: scope `instance`, name, nonce, key id; kept: the hint, at its cap of 1,024.
      const room = MAX_VALUE_BYTES - rowOverhead("secrets") - 8 - 1 - 1 - 1 - 1024;
      expect((yield* Effect.flip(swap(room + 1)))._tag).toBe("SecretRowsError");
      expect(yield* swap(room)).toBe(true);
      // A hint past its cap is refused when written.
      expect(
        (yield* Effect.flip(
          rows.put({
            ...at,
            nonce: Uint8Array.of(1),
            ciphertext: Uint8Array.of(2),
            hint: "h".repeat(1025),
            keyId: "k",
          }),
        ))._tag,
      ).toBe("SecretRowsError");
    }).pipe(Effect.provide(Services)),
  );
});

describe("pages", () => {
  it.effect("reposSeatsAndUnsyncedPage", () =>
    Effect.gen(function* () {
      const w = yield* Workspaces;
      const b = yield* Billing;
      for (let i = 1; i <= 5; i++)
        yield* w.setHasConfig(1 + (i % 2), { repoId: i, name: name(`o/r${i}`) }, true, T0);
      const all: Array<string> = [];
      let after = Option.none<{ installationId: number; name: string }>();
      for (let i = 0; i < 5; i++) {
        const page = yield* w.repos(2, after);
        all.push(...page.rows.map((r) => `${r.installationId}:${r.repo}`));
        if (Option.isNone(page.next)) break;
        after = page.next;
      }
      expect(all).toEqual(["1:o/r2", "1:o/r4", "2:o/r1", "2:o/r3", "2:o/r5"]);
      const of2 = yield* w.reposOf(2, 2, Option.none());
      const rest = yield* w.reposOf(2, 2, of2.next);
      expect([...of2.rows, ...rest.rows].map((r) => r.repoId)).toEqual([1, 3, 5]);
      expect((yield* Effect.flip(w.repos(0, Option.none())))._tag).toBe("StoreError");

      for (const login of ["Cy", "ann", "Bob"]) yield* b.addSeat(1, login, T0);
      const seats = yield* b.seats(1, 2, Option.none());
      const more = yield* b.seats(1, 2, seats.next);
      expect([seats.rows, more.rows, more.next]).toEqual([["ann", "Bob"], ["Cy"], Option.none()]);

      for (const id of [7, 8, 9]) {
        yield* b.setSubscription(id, {
          customer: "c",
          id: "s",
          item: "i",
          status: "active",
          quantity: 5,
          trialEnd: Option.none(),
        });
      }
      const u = yield* b.unsynced(2, Option.none());
      const u2 = yield* b.unsynced(2, u.next);
      expect([u.rows.map((x) => x.installationId), u2.rows.map((x) => x.installationId)]).toEqual([
        [7, 8],
        [9],
      ]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("pendingRedeliveriesComeAPageAtATime", () =>
    Effect.gen(function* () {
      const r = yield* Redeliveries;
      const listing = Array.from({ length: 5 }, (_, i) => ({
        id: 5 - i,
        guid: `g${5 - i}`,
        delivered: false,
      }));
      const page = yield* r.take(listing, T0, 2);
      expect([page.redeliver.map((d) => d.id), page.more]).toEqual([[1, 2], true]);
      const rest = yield* r.take([], T0, 10);
      expect([rest.redeliver.length, rest.more]).toEqual([5, false]);
    }).pipe(Effect.provide(Services)),
  );

  it.effect("theReadsOfAPageOrOfTheLargestGroupsBindTheirLimit", () =>
    Effect.gen(function* () {
      // What a bound changes is the rows read, not the answer: so the statements themselves.
      const texts: Array<string> = [];
      const recording = (self: Effect.Effect<unknown, unknown, never>) =>
        Effect.provideService(self, Statement.CurrentTransformer, (st) =>
          Effect.sync(() => {
            texts.push(st.compile()[0].replace(/\s+/g, " "));
            return st;
          }),
        );
      const r = yield* Redeliveries;
      const h = yield* History;
      yield* recording(r.take([], T0, 2));
      yield* recording(h.developerStats(1, everything, 30, T0));
      expect(
        texts.some((t) =>
          /FROM redeliveries WHERE given_up = 0 ORDER BY attempted_at, delivery_id LIMIT \?/.test(
            t,
          ),
        ),
      ).toBe(true);
      expect(
        texts.some((t) =>
          /GROUP BY e.author_login ORDER BY total DESC, e.author_login LIMIT \?/.test(t),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(Services)),
  );
});
