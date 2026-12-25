// A repository name GitHub cannot have never reaches a cache or a comparison. The attack: once
// `acme/kernel` is known, `acme/Kernel` (U+212A, the Kelvin sign, which `toLowerCase` folds to
// `k`) was authorised from the cache without GitHub being asked.
import { describe, expect, it } from "@effect/vitest";
import { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Auth } from "../src/Auth.ts";
import type { AuthError } from "../src/errors.ts";
import { fullNameKey, repoKey, validOwner } from "../src/names.ts";
import {
  asRepo,
  bearer,
  type Call,
  type Scripted,
  session,
  withCookies,
  world,
} from "./support.ts";

const ok = (body: unknown): Scripted => [200, "", JSON.stringify(body)];
const repo = (s: string) => Option.getOrThrow(RepoName.parse(s));

/** Every code point past ASCII whose `toLowerCase()` or `toUpperCase()` holds an ASCII letter. */
const foldsToAscii: ReadonlyArray<string> = (() => {
  const found: Array<string> = [];
  for (let cp = 0x80; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    if (/[A-Za-z]/.test(c.toLowerCase()) || /[A-Za-z]/.test(c.toUpperCase())) found.push(c);
  }
  return found;
})();

describe("repository names", () => {
  it("theSweepFindsTheKnownFolds", () => {
    // The Kelvin sign, the dotted and dotless i, the long s, and the ligatures among them.
    for (const c of ["K", "İ", "ı", "ſ"]) expect(foldsToAscii).toContain(c);
  });

  it("aNameWithAnyOfThemHasNoKeyAndAnAsciiNameFoldsAsciiOnly", () => {
    for (const c of foldsToAscii) {
      for (const name of [`acme/${c}ernel`, `${c}cme/kernel`, `acme/kerne${c}`]) {
        expect(repoKey(repo(name)), `U+${c.codePointAt(0)?.toString(16)}`).toEqual(Option.none());
      }
    }
    expect(repoKey(repo("Acme-Co/Ker_nel.js"))).toEqual(Option.some("acme-co/ker_nel.js"));
    for (const bad of ["acme/.", "acme/..", "a b/c", "a/b c", "acme/k%65rnel", "o\u0000/r"]) {
      expect(repoKey(repo(bad)), bad).toEqual(Option.none());
    }
  });

  it("anOwnerIsAnAccountsAlphabetAndNoMore", () => {
    // A dot is a repository's, never an account's.
    expect(repoKey(repo("../x"))).toEqual(Option.none());
    expect(repoKey(repo("a.b/x"))).toEqual(Option.none());
    // An Enterprise Managed User's underscore is an account's.
    expect(repoKey(repo("octo_acme/x"))).toEqual(Option.some("octo_acme/x"));
    expect(validOwner("octo_acme")).toBe(true);
    expect(validOwner("a.b")).toBe(false);
    expect(validOwner("")).toBe(false);
  });

  it("aFullNameIsKeyedAsItsParts", () => {
    expect(fullNameKey("Acme/Kernel")).toEqual(Option.some("acme/kernel"));
    expect(fullNameKey("acme/\u212aernel")).toEqual(Option.none());
    expect(fullNameKey("acme")).toEqual(Option.none());
    expect(fullNameKey("acme/a/b")).toEqual(Option.none());
    expect(fullNameKey("/x")).toEqual(Option.none());
    expect(fullNameKey("a./x")).toEqual(Option.none());
    expect(fullNameKey("acme/..")).toEqual(Option.none());
  });

  it.effect("aFoldingNameIsNeverAuthorisedFromTheCacheNorAskedOfGitHub", () => {
    const w = world({
      github: (call: Call): Scripted => {
        if (call.path === "/rate_limit") return ok({});
        if (call.path === "/repos/acme/kernel")
          return ok({ ...asRepo(call.path), permissions: { push: true, admin: true } });
        if (call.path === "/repos/acme/kernel/installation") return ok({ id: 1 });
        if (call.path.startsWith("/user/installations/1/repositories")) {
          return ok({ repositories: [{ full_name: "acme/kernel" }] });
        }
        return [404, "", "{}"];
      },
    });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const token = yield* auth.caller(bearer("ghp_t"));
        expect(yield* token.workspaceOf(repo("acme/kernel"))).toBe(1);
        yield* session("tok");
        const user = yield* auth.caller(withCookies("mp_session=tok"));
        if (user._tag !== "User") throw new Error("not signed in");
        expect(yield* user.repo(1, repo("acme/kernel"))).toBe(1);
        const asked = w.calls.length;
        for (const c of foldsToAscii) {
          const name = repo(`acme/${c}ernel`);
          const calls: ReadonlyArray<Effect.Effect<unknown, AuthError>> = [
            token.workspaceOf(name),
            token.repoAdmin(1, name),
            token.installationOn(name),
            user.repo(1, name),
            user.signedIn.mayPush(name),
          ];
          for (const call of calls) {
            const e = yield* Effect.flip(call);
            expect(e._tag === "AuthRefused" && [e.status, e.message]).toEqual([
              404,
              `No repo ${name}.`,
            ]);
          }
        }
        // Refused before any cache or GitHub call.
        expect(w.calls.length).toBe(asked);
      }),
    );
  });
});
