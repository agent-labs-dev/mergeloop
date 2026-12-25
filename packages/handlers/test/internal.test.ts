// An internal error's reason never reaches a client: it is logged, and the client is told
// `internal error`. The Rust redirects with the reason; this differs on purpose.
import { describe, it } from "@effect/vitest";
import { pkceChallenge } from "@mergeloop/auth";
import { GITHUB_APP, VaultDecryptError } from "@mergeloop/vault";
import * as Effect from "effect/Effect";
import { expect } from "vitest";
import { app, req, setupSession } from "./support.ts";

const REASON = "cannot decrypt github-app: was MERGELOOP_SECRET_KEY changed?";

/** A world whose vault cannot open the GitHub App: the master key changed under it. */
const keyChanged = () =>
  app({
    hostedApp: false,
    vault: (v) => ({
      ...v,
      get: (scope, name) =>
        name === GITHUB_APP
          ? Effect.fail(new VaultDecryptError({ message: REASON, name: GITHUB_APP }))
          : v.get(scope, name),
    }),
  });

const told = (location: string | undefined) => decodeURIComponent(location ?? "");

describe("an internal error, redirected", () => {
  it.effect("tells the browser `internal error`, and the log why", () => {
    const a = keyChanged();
    return a.run(
      Effect.gen(function* () {
        const login = yield* a.fetch(req("GET", "/auth/login"));
        expect(login.status).toBe(303);
        expect(login.headers.location).toBe("/?error=internal%20error");
        expect(a.logs.some((l) => l.includes(REASON))).toBe(true);
        const callback = yield* a.fetch(
          req("GET", "/auth/callback?code=c&state=s", { headers: { cookie: "mp_oauth=s.x" } }),
        );
        expect(told(callback.headers.location)).not.toContain("decrypt");
      }),
    );
  });

  it.effect("tells an MCP client `internal error` too", () => {
    const a = keyChanged();
    return a.run(
      Effect.gen(function* () {
        const challenge = yield* pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
        const res = yield* a.fetch(
          req(
            "GET",
            `/oauth/authorize?response_type=code&client_id=c&redirect_uri=${encodeURIComponent("http://127.0.0.1:9/cb")}&state=s&code_challenge=${challenge}&code_challenge_method=S256`,
          ),
        );
        expect(told(res.headers.location)).not.toContain("decrypt");
        expect(told(res.headers.location)).toContain("internal error");
      }),
    );
  });

  it.effect("tells the setup's browser `internal error`", () => {
    const a = keyChanged();
    return a.run(
      Effect.gen(function* () {
        yield* setupSession("PLANTED0setup0for0internal0x1");
        const res = yield* a.fetch(
          req("GET", "/setup/callback?code=c&state=s", {
            headers: { cookie: "mp_session=PLANTED0setup0for0internal0x1; mp_manifest=s" },
          }),
        );
        expect(told(res.headers.location)).not.toContain("decrypt");
        expect(res.headers.location).toBe("/?error=internal%20error");
      }),
    );
  });
});

describe("a failed MCP sign-in, returned to its client", () => {
  it.effect("tells the client `internal error`, and the log why", () => {
    const a = app({
      // GitHub fails the exchange of its code: an internal error, with its own words.
      github: (call) =>
        call.path === "/login/oauth/access_token"
          ? [500, "", '{"message":"PLANTED0github0said0this0w1"}']
          : [404, "", "{}"],
    });
    return a.run(
      Effect.gen(function* () {
        const challenge = yield* pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
        const toGitHub = yield* a.fetch(
          req(
            "GET",
            `/oauth/authorize?response_type=code&client_id=c&redirect_uri=${encodeURIComponent("http://127.0.0.1:9/cb")}&state=s&code_challenge=${challenge}&code_challenge_method=S256`,
          ),
        );
        const state = new URL(toGitHub.headers.location ?? "").searchParams.get("state");
        const cookies = toGitHub.cookies.map((c) => c.split(";")[0]).join("; ");
        const back = yield* a.fetch(
          req("GET", `/auth/callback?code=c&state=${state}`, { headers: { cookie: cookies } }),
        );
        const to = new URL(back.headers.location ?? "");
        expect(to.origin + to.pathname).toBe("http://127.0.0.1:9/cb");
        expect(to.searchParams.get("error_description")).toBe("internal error");
        expect(told(back.headers.location)).not.toContain("PLANTED0github");
        expect(a.logs.some((l) => l.includes("MCP sign-in failed"))).toBe(true);
      }),
    );
  });
});
