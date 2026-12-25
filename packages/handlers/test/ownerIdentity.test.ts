// Every GitHub answer the owner rule relies on is tied to the installation's account by id, in
// that answer itself. For each id the rule reads, the answer of a write it allows is sent again
// with that id changed, absent, null, a string of the number, and another type: each refused, and
// the workspace's key left in place. An id that does not read is GitHub failing (502); a valid
// id that differs is GitHub's own answer of someone else, refused as the rule refuses them.
import { describe, expect, it } from "@effect/vitest";
import { apiKeySecret, Scope, Vault } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { githubAs, type OwnerKind } from "./ownerWalk.ts";
import { app, type Call, req, type Scripted, session } from "./support.ts";

type Body = Record<string, unknown>;

/** One id of one answer: where it is asked, and how a write it allows is refused on another. */
interface Read {
  readonly name: string;
  /** A write this scenario's caller may make. */
  readonly kind: OwnerKind;
  readonly path: (p: string) => boolean;
  /** The object holding the id, in the answer's body. */
  readonly holder: (body: Body) => Body;
  readonly key: string;
  /** The status a valid id of another account gets. */
  readonly other: number;
}

/** The caller's own listing of the App's installations, where the rule reads installation 1. */
const listing = (p: string) => p.startsWith("/user/installations?");
const row = (b: Body) => (b.installations as ReadonlyArray<Body>)[0] as Body;

const READS: ReadonlyArray<Read> = [
  {
    name: "the installation's id, in the caller's listing",
    kind: "owner",
    path: listing,
    holder: row,
    key: "id",
    // Another installation listed, this one not: no workspace of theirs.
    other: 404,
  },
  {
    name: "the installation's account id, an organization",
    kind: "owner",
    path: listing,
    holder: (b) => row(b).account as Body,
    key: "id",
    // The membership's organization is the account's no longer.
    other: 502,
  },
  {
    name: "the installation's account id, a personal account",
    kind: "personalSelf",
    path: listing,
    holder: (b) => row(b).account as Body,
    key: "id",
    // The caller is not that account.
    other: 403,
  },
  {
    name: "the caller's id, on a personal account",
    kind: "personalSelf",
    path: (p) => p === "/user",
    holder: (b) => b,
    key: "id",
    other: 403,
  },
  {
    name: "the membership's organization id",
    kind: "owner",
    path: (p) => p.startsWith("/user/memberships/orgs/"),
    holder: (b) => b.organization as Body,
    key: "id",
    other: 502,
  },
];

/** Each way an id can be other than the one held: `undefined` deletes it. */
const VARIANTS: ReadonlyArray<readonly [string, (id: unknown) => unknown, "other" | 502]> = [
  ["changed", () => 7999, "other"],
  ["absent", () => undefined, 502],
  ["null", () => null, 502],
  ["a string of the number", (id) => String(id), 502],
  ["a boolean", () => true, 502],
  ["a fraction", (id) => Number(id) + 0.5, 502],
  ["an array", (id) => [id], 502],
];

/** `answer` with the read's id rewritten by `change`, or untouched where `change` is none. */
const rewrite = (answer: Scripted, read: Read, change?: (id: unknown) => unknown): Scripted => {
  if (change === undefined) return answer;
  const [status, headers, text] = answer;
  const body = JSON.parse(text as string) as Body;
  const holder = read.holder(body);
  const next = change(holder[read.key]);
  if (next === undefined) delete holder[read.key];
  else holder[read.key] = next;
  return [status, headers, JSON.stringify(body)];
};

const write = (read: Read, change?: (id: unknown) => unknown) => {
  const asked: Array<string> = [];
  const a = app({
    github: (call: Call) => {
      asked.push(call.path);
      const answer = githubAs(read.kind)(call);
      return call.method === "GET" && read.path(call.path) ? rewrite(answer, read, change) : answer;
    },
  });
  return a.run(
    Effect.gen(function* () {
      const cookie = "PLANTED0owner0identity0session";
      yield* session(cookie);
      const vault = yield* Vault;
      const scope = Scope.installation(1);
      const key = apiKeySecret("openai");
      yield* vault.set(scope, key, Redacted.make("PLANTED0model0key"));
      const response = yield* a.fetch(
        req("DELETE", "/api/w/1/settings/api-keys/openai", {
          headers: { cookie: `mp_session=${cookie}`, origin: "http://localhost:8080" },
        }),
      );
      return {
        status: response.status,
        kept: Option.isSome(yield* vault.get(scope, key)),
        reached: asked.some(read.path),
      };
    }),
  );
};

describe("every answer the owner rule relies on names the installation's account by id", () => {
  for (const read of READS) {
    it.effect(`${read.name}: as sent, the write goes through`, () =>
      Effect.gen(function* () {
        expect(yield* write(read)).toEqual({ status: 200, kept: false, reached: true });
      }),
    );
    for (const [variant, change, status] of VARIANTS) {
      it.effect(`${read.name}, ${variant}: refused, nothing written`, () =>
        Effect.gen(function* () {
          const expected = status === "other" ? read.other : status;
          expect(yield* write(read, change)).toEqual({
            status: expected,
            kept: true,
            reached: true,
          });
        }),
      );
    }
  }
});
