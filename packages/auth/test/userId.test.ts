// A session keeps its user's GitHub id: sign-in stores it, each hourly check keeps it, and a
// session made before sessions kept it gains it at its next check. One person is one caller.
import { describe, expect, it } from "@effect/vitest";
import { User } from "@mergeloop/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Auth } from "../src/Auth.ts";
import { RECHECK } from "../src/constants.ts";
import { TOO_MANY_INSTALLATIONS } from "../src/signIn.ts";
import {
  type Call,
  params,
  queryParam,
  redirectOf,
  type Scripted,
  session,
  stored,
  T0,
  userToken,
  withCookies,
  world,
} from "./support.ts";

/** GitHub as a sign-in and a check meet it: `ana`, id 4200, who reaches installation 1. */
const github = (call: Call): Scripted => {
  switch (`${call.method} ${call.path}`) {
    case "POST /login/oauth/access_token":
      return [200, "", '{"access_token":"ghu_ana","token_type":"bearer"}'];
    case "GET /user":
      return [200, "", '{"login":"ana","id":4200,"avatar_url":""}'];
    case "GET /user/installations?per_page=100&page=1":
      return [
        200,
        "",
        '{"total_count":1,"installations":[{"id":1,"account":{"login":"o","type":"Organization","avatar_url":""}}]}',
      ];
    default:
      return [404, "", "{}"];
  }
};

const userIdOf = (token: string) =>
  Effect.map(stored(token), (s) =>
    Option.flatMap(s, (x) =>
      x.kind._tag === "User" ? Option.fromNullishOr(x.kind.userId) : Option.none(),
    ),
  );

describe("a session's GitHub user id", () => {
  it.effect("sign-in keeps the id GitHub gave", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("")));
        const back = redirectOf(
          yield* auth.loginCallback(
            withCookies(...toGithub.cookies),
            params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
          ),
        );
        const token = (back.cookies[0] ?? "").slice("mp_session=".length);
        expect(yield* userIdOf(token)).toEqual(Option.some(4200));
      }),
    );
  });

  it.effect("each check keeps it", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", {
          userId: 4200,
          checkedAt: T0 - RECHECK,
          github: userToken("ghu_ana", null),
        });
        const auth = yield* Auth;
        yield* auth.caller(withCookies("mp_session=tok"));
        expect(w.calls.some((c) => c.path === "/user/installations?per_page=100&page=1")).toBe(
          true,
        );
        expect(yield* userIdOf("tok")).toEqual(Option.some(4200));
        // It has the id: GitHub is not asked again who they are.
        expect(w.calls.filter((c) => c.path === "/user").length).toBe(0);
      }),
    );
  });

  it.effect("a session made before sessions kept it gains it at its next check", () => {
    const w = world({ github });
    return w.run(
      Effect.gen(function* () {
        yield* session("tok", { checkedAt: T0 - RECHECK, github: userToken("ghu_ana", null) });
        expect(yield* userIdOf("tok")).toEqual(Option.none());
        const auth = yield* Auth;
        yield* auth.caller(withCookies("mp_session=tok"));
        expect(yield* userIdOf("tok")).toEqual(Option.some(4200));
      }),
    );
  });
});

describe("the bound on a user's installations", () => {
  it.effect("past it at sign-in: told so, in words, and no session made", () => {
    const w = world({
      github: (call) =>
        call.path === "/user/installations?per_page=100&page=1"
          ? [
              200,
              "",
              JSON.stringify({
                total_count: User.MAX_INSTALLATION_PAGES * 100 + 1,
                installations: [],
              }),
            ]
          : github(call),
    });
    return w.run(
      Effect.gen(function* () {
        const auth = yield* Auth;
        const toGithub = redirectOf(yield* auth.login(params("")));
        const back = redirectOf(
          yield* auth.loginCallback(
            withCookies(...toGithub.cookies),
            params(`code=gh&state=${queryParam(toGithub.location, "state")}`),
          ),
        );
        expect(decodeURIComponent(back.location)).toContain(TOO_MANY_INSTALLATIONS);
        expect(back.cookies.some((c) => c.startsWith("mp_session=") && c.length > 12)).toBe(false);
        // One page asked: its count said enough.
        expect(w.calls.filter((c) => c.path.startsWith("/user/installations")).length).toBe(1);
      }),
    );
  });
});
