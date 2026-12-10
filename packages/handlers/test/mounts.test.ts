// What each auth route hands its flow, seen from outside: the request's parts reach it whole.
import { describe, it } from "@effect/vitest";
import { hash } from "@mergeloop/auth";
import { RepoName } from "@mergeloop/core";
import { Projection, Sessions, Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { expect } from "vitest";
import { app, MIN, req, session, T0 } from "./support.ts";

const SETUP_TOKEN = "PLANTED0setup0token0of0the0deploy0f6";

describe("the auth routes hand their flows the request", () => {
  it.effect("logout ends the session its cookie holds, and clears the cookie", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("PLANTED0leaving0session0token0z9");
        const res = yield* a.fetch(
          req("POST", "/auth/logout", {
            headers: { cookie: "mp_session=PLANTED0leaving0session0token0z9" },
          }),
        );
        expect(res.status).toBe(204);
        expect(res.cookies).toEqual(["mp_session=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax"]);
        const sessions = yield* Sessions;
        expect(
          yield* sessions.session(yield* hash("PLANTED0leaving0session0token0z9"), T0),
        ).toEqual(Option.none());
      }),
    );
  });

  it.effect("installed signs in again into the workspace it was given", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        const to = yield* a.fetch(req("GET", "/setup/installed?installation_id=42"));
        expect([to.status, to.headers.location]).toEqual([303, "/auth/login?installation_id=42"]);
        const none = yield* a.fetch(req("GET", "/setup/installed"));
        expect(none.headers.location).toBe("/auth/login");
      }),
    );
  });

  it.effect("unlock reads the token it was sent: the right one opens a setup session", () => {
    const a = app({ hostedApp: false, setupToken: SETUP_TOKEN });
    return a.run(
      Effect.gen(function* () {
        const unlock = (token: string) =>
          a.fetch(
            req("POST", "/api/setup/unlock", {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ token }),
            }),
          );
        const wrong = yield* unlock("nope");
        expect([wrong.status, wrong.text]).toEqual([403, "That is not the setup token."]);
        const right = yield* unlock(` ${SETUP_TOKEN} `);
        expect(right.status).toBe(204);
        const set = right.cookies[0] ?? "";
        expect(set).toMatch(/^mp_session=[^;]+; Max-Age=3600; Path=\/; HttpOnly; SameSite=Lax$/);
        const manifest = yield* a.fetch(
          req("POST", "/api/setup/manifest", {
            headers: { cookie: set.split(";")[0] ?? "", "content-type": "application/json" },
            body: '{"owner":"acme","organization":true}',
          }),
        );
        expect(manifest.status).toBe(200);
      }),
    );
  });
});

describe("the review track record's last band", () => {
  it.effect("holds 100% with 95%", () => {
    const a = app();
    return a.run(
      Effect.gen(function* () {
        yield* session("PLANTED0band0session0token0y8");
        const workspaces = yield* Workspaces;
        yield* workspaces.setEnabled(
          1,
          { repoId: 10, name: Option.getOrThrow(RepoName.parse("o/r")) },
          Option.some(true),
          T0,
        );
        const projection = yield* Projection;
        yield* projection.apply([
          {
            _tag: "Review",
            installationId: 1,
            repoId: 10,
            reviewId: 1,
            number: 1,
            status: "approved",
            answered: false,
            waitedSecs: Option.none(),
            findings: [
              {
                id: "f",
                kind: "other",
                confidence: 100,
                lean: "fine",
                asked: false,
                sentBack: false,
                withdrawn: false,
                outcome: null,
              },
            ],
            answers: {},
            createdAt: T0 - MIN,
            version: 1,
          },
        ]);
        const res = yield* a.fetch(
          req("GET", "/api/w/1/settings/review", {
            headers: { cookie: "mp_session=PLANTED0band0session0token0y8" },
          }),
        );
        const view = JSON.parse(res.text);
        expect(view.history[4].kind).toBe("other");
        expect(view.history[4].bands[9].findings).toBe(1);
      }),
    );
  });
});
