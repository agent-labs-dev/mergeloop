// The vault's two conditional writes, `deleteIf` and `putReplacing`, as one table of scenarios run
// against both of `SecretRows`' implementations: in memory, which tests use, and on the workspace
// database, which production uses. Each scenario says what is there before, the write, what it
// answers, and every row after.
import { describe, expect, it } from "@effect/vitest";
import {
  Scope,
  SECRET_ROW_CAPS,
  SecretRows,
  type SecretRowsShape,
  type SecretRowWrite,
  Vault,
  type VaultShape,
} from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { TestClock } from "effect/testing";
import { secretRows } from "../src/index.ts";
import { MAX_VALUE_BYTES, TABLES } from "../src/internal.ts";
import { Db } from "./support.ts";

const W = Scope.installation(7);
const OTHER = Scope.installation(8);
const BAD = Scope.installation(-1);

const nonce = (n: number) => new Uint8Array(12).fill(n);
const row = (scope: Scope, name: string, n: number, hint = `h${n}`): SecretRowWrite => ({
  scope,
  name,
  nonce: nonce(n),
  ciphertext: new Uint8Array(32).fill(n),
  hint,
  keyId: "k1",
});

const BACKENDS = [
  ["in memory", () => SecretRows.memory()],
  ["on the workspace database", () => secretRows.pipe(Layer.provide(Db))],
] as const;

/** A row as the table states it after the write: its hint, and whether the write's clock is on it. */
type After = Readonly<Record<string, { readonly hint: string; readonly written: boolean }>>;

interface Scenario {
  readonly name: string;
  readonly before: ReadonlyArray<SecretRowWrite>;
  readonly write: (rows: SecretRowsShape) => Effect.Effect<boolean, unknown>;
  /** `true` or `false` as answered, or the failure's tag. */
  readonly answers: boolean | "SecretRowsError";
  readonly after: After;
}

const at = (scope: Scope, name: string) => `${Scope.key(scope)}/${name}`;
const seeded = (r: SecretRowWrite) => ({ [at(r.scope, r.name)]: { hint: r.hint, written: false } });
const kept = (...rs: ReadonlyArray<SecretRowWrite>): After => Object.assign({}, ...rs.map(seeded));

const device = row(W, "device", 1);
const login = row(W, "login", 4);
const newLogin = row(W, "login", 5);
const written = (r: SecretRowWrite) => ({ [at(r.scope, r.name)]: { hint: r.hint, written: true } });

const SCENARIOS: ReadonlyArray<Scenario> = [
  {
    name: "deleteIf, the row there as read: deleted",
    before: [device],
    write: (rows) => rows.deleteIf(W, "device", nonce(1)),
    answers: true,
    after: {},
  },
  {
    name: "deleteIf, the row there as another version: kept",
    before: [device],
    write: (rows) => rows.deleteIf(W, "device", nonce(2)),
    answers: false,
    after: kept(device),
  },
  {
    name: "deleteIf, no row there",
    before: [],
    write: (rows) => rows.deleteIf(W, "device", nonce(1)),
    answers: false,
    after: {},
  },
  {
    name: "deleteIf, another workspace's row of that name and version: kept",
    before: [row(OTHER, "device", 1)],
    write: (rows) => rows.deleteIf(W, "device", nonce(1)),
    answers: false,
    after: kept(row(OTHER, "device", 1)),
  },
  {
    name: "deleteIf, another name of that version in the workspace: kept",
    before: [row(W, "a", 1), row(W, "b", 1)],
    write: (rows) => rows.deleteIf(W, "a", nonce(1)),
    answers: true,
    after: kept(row(W, "b", 1)),
  },
  {
    name: "deleteIf, a scope no row can have",
    before: [],
    write: (rows) => rows.deleteIf(BAD, "device", nonce(1)),
    answers: "SecretRowsError",
    after: {},
  },
  {
    name: "putReplacing another name, the replaced there as read: written, the replaced gone",
    before: [device],
    write: (rows) => rows.putReplacing(newLogin, { name: "device", expectedNonce: nonce(1) }),
    answers: true,
    after: written(newLogin),
  },
  {
    name: "putReplacing another name, over a row of the written name: written over it",
    before: [device, login],
    write: (rows) => rows.putReplacing(newLogin, { name: "device", expectedNonce: nonce(1) }),
    answers: true,
    after: written(newLogin),
  },
  {
    name: "putReplacing another name, the replaced there as another version: nothing changed",
    before: [device, login],
    write: (rows) => rows.putReplacing(newLogin, { name: "device", expectedNonce: nonce(2) }),
    answers: false,
    after: kept(device, login),
  },
  {
    name: "putReplacing another name, the replaced not there: nothing written",
    before: [login],
    write: (rows) => rows.putReplacing(newLogin, { name: "device", expectedNonce: nonce(1) }),
    answers: false,
    after: kept(login),
  },
  {
    name: "putReplacing another name, another workspace's row as the replaced: nothing changed",
    before: [row(OTHER, "device", 1), login],
    write: (rows) => rows.putReplacing(newLogin, { name: "device", expectedNonce: nonce(1) }),
    answers: false,
    after: kept(row(OTHER, "device", 1), login),
  },
  {
    name: "putReplacing the same name, there as read: written in its place",
    before: [login],
    write: (rows) => rows.putReplacing(newLogin, { name: "login", expectedNonce: nonce(4) }),
    answers: true,
    after: written(newLogin),
  },
  {
    name: "putReplacing the same name, there as another version: nothing changed",
    before: [login],
    write: (rows) => rows.putReplacing(newLogin, { name: "login", expectedNonce: nonce(3) }),
    answers: false,
    after: kept(login),
  },
  {
    name: "putReplacing the same name, not there: nothing written",
    before: [],
    write: (rows) => rows.putReplacing(newLogin, { name: "login", expectedNonce: nonce(4) }),
    answers: false,
    after: {},
  },
  {
    name: "putReplacing the same name, the new row of the version read: written",
    before: [login],
    write: (rows) =>
      rows.putReplacing(row(W, "login", 4, "again"), { name: "login", expectedNonce: nonce(4) }),
    answers: true,
    after: written(row(W, "login", 4, "again")),
  },
  {
    name: "putReplacing the same name, another workspace's row of that name and version",
    before: [row(OTHER, "login", 4)],
    write: (rows) => rows.putReplacing(newLogin, { name: "login", expectedNonce: nonce(4) }),
    answers: false,
    after: kept(row(OTHER, "login", 4)),
  },
  {
    name: "putReplacing, a hint at its 1,024-byte cap: written",
    before: [device],
    write: (rows) =>
      rows.putReplacing(row(W, "login", 5, "é".repeat(512)), {
        name: "device",
        expectedNonce: nonce(1),
      }),
    answers: true,
    after: written(row(W, "login", 5, "é".repeat(512))),
  },
  {
    name: "putReplacing, a hint a byte past its cap: refused, nothing changed",
    before: [device],
    write: (rows) =>
      rows.putReplacing(row(W, "login", 5, `${"é".repeat(512)}x`), {
        name: "device",
        expectedNonce: nonce(1),
      }),
    answers: "SecretRowsError",
    after: kept(device),
  },
  {
    name: "putReplacing, a row past the row limit: refused, nothing changed",
    before: [device],
    write: (rows) =>
      rows.putReplacing(
        { ...newLogin, ciphertext: new Uint8Array(2_000_000) },
        { name: "device", expectedNonce: nonce(1) },
      ),
    answers: "SecretRowsError",
    after: kept(device),
  },
  {
    name: "putReplacing, a scope no row can have",
    before: [],
    write: (rows) =>
      rows.putReplacing(row(BAD, "login", 5), { name: "device", expectedNonce: nonce(1) }),
    answers: "SecretRowsError",
    after: {},
  },
];

/** Every row of the scenario's two workspaces, as the table states them. */
const rowsAfter = (rows: SecretRowsShape, writtenAt: string) =>
  Effect.gen(function* () {
    const out: Record<string, { hint: string; written: boolean }> = {};
    for (const scope of [W, OTHER]) {
      for (const name of ["a", "b", "device", "login"]) {
        const found = yield* rows.get(scope, name);
        if (Option.isSome(found)) {
          out[at(scope, name)] = {
            hint: found.value.hint,
            written: found.value.updatedAt === writtenAt,
          };
        }
      }
    }
    return out;
  });

describe("deleteIf and putReplacing: one table, both implementations", () => {
  it.effect.each(
    BACKENDS.flatMap(([backend, layer]) =>
      SCENARIOS.map((s) => [`${backend}: ${s.name}`, layer, s] as const),
    ),
  )("%s", ([, layer, s]) =>
    Effect.gen(function* () {
      const rows = yield* SecretRows;
      for (const r of s.before) yield* rows.put(r);
      yield* TestClock.adjust("1 minute");
      const writtenAt = new Date(60_000).toISOString();
      const answered = yield* s
        .write(rows)
        .pipe(
          Effect.catch((e) =>
            Effect.succeed((e as { readonly _tag?: string })._tag ?? "a failure untagged"),
          ),
        );
      expect(answered).toBe(s.answers);
      expect(yield* rowsAfter(rows, writtenAt)).toEqual(s.after);
    }).pipe(Effect.provide(layer())),
  );
});

describe("setWithHintReplacing over both implementations", () => {
  const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";
  /** The login's value and hint, as the vault reads them. */
  const written = (vault: VaultShape) =>
    Effect.gen(function* () {
      const read = Option.getOrThrow(yield* vault.get(W, "login"));
      const status = Option.getOrThrow(yield* vault.status(W, "login"));
      return [Redacted.value(read.value), status.hint];
    });
  it.effect.each(BACKENDS.map(([backend, layer]) => [backend, layer] as const))(
    "%s: in place of the same name, and of another, the value and hint written",
    ([, layer]) =>
      Effect.gen(function* () {
        const vault = yield* Vault;
        yield* vault.setWithHint(W, "login", "token-1", "h1");
        const v1 = Option.getOrThrow(yield* vault.get(W, "login")).version;
        expect(
          yield* vault.setWithHintReplacing(W, "login", "token-2", "h2", {
            name: "login",
            version: v1,
          }),
        ).toBe(true);
        expect(yield* written(vault)).toEqual(["token-2", "h2"]);
        expect(
          yield* vault.setWithHintReplacing(W, "login", "token-3", "h3", {
            name: "login",
            version: v1,
          }),
        ).toBe(false);
        yield* vault.setWithHint(W, "device", "d", "code");
        const d = Option.getOrThrow(yield* vault.get(W, "device")).version;
        expect(
          yield* vault.setWithHintReplacing(W, "login", "token-4", "h4", {
            name: "device",
            version: d,
          }),
        ).toBe(true);
        expect(yield* written(vault)).toEqual(["token-4", "h4"]);
        expect(yield* vault.get(W, "device")).toEqual(Option.none());
      }).pipe(Effect.provide(Vault.layerFromKeys(Redacted.make(KEY)).pipe(Layer.provide(layer())))),
  );
});

describe("the caps memory checks", () => {
  it("are the workspace database's", () => {
    const t = TABLES.secrets;
    expect(SECRET_ROW_CAPS).toEqual({
      scope: t.scope,
      name: t.name,
      nonce: t.nonce,
      hint: t.hint,
      keyId: t.key_id,
      row: MAX_VALUE_BYTES,
    });
    expect(Object.keys(t)).toHaveLength(7);
  });
});
