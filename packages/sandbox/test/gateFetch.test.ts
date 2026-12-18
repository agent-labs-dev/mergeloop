// The sandbox Worker's default fetch, over a fake runner, model proxy and internet: props that name
// no run get a bare 404 and reach no runner; every other request passes the gate and the run's
// grant, then goes to the runner's mailbox, the model proxy or the internet by the host it was
// allowed for; and each run keeps one sender, so its pool of response bytes is leased once.
import { describe, expect, it } from "@effect/vitest";
import type { Custody, Gate, Rows } from "@mergeloop/gate";
import * as Effect from "effect/Effect";
import * as GF from "../src/gateFetch.ts";
import type * as Mailbox from "../src/mailbox.ts";

const props = (p: Partial<Rows.Props> = {}): Rows.Props => ({
  role: "job",
  key: "fake-runner-key",
  nonce: "1/1",
  host: "github.com",
  repo: "Owner/Repo",
  agent: true,
  ...p,
});

/** A world of fakes: what each runner, the proxy and the internet were asked. */
const world = (grant: Custody.Grant = { _tag: "Pass" }) => {
  const log: Array<string> = [];
  const runners: Array<string> = [];
  const sent: Array<{ url: string; auth: string | undefined }> = [];
  const runner = (key: string): GF.Runner => {
    runners.push(key);
    const who = (c: Mailbox.Caller) => `${key} ${c.attempt}/${c.run}`;
    return {
      grant: (caller, decision: Gate.Decision, external) =>
        Effect.sync(() => {
          log.push(`grant ${who(caller)} ${decision._tag} ${external ? "external" : "internal"}`);
          return grant;
        }),
      responseBytes: (caller, bytes) =>
        Effect.sync(() => {
          log.push(`bytes ${who(caller)} ${bytes}`);
          return true;
        }),
      denied: (caller, denial) =>
        Effect.sync(() => {
          log.push(`denied ${who(caller)} ${denial.reason}`);
          return true;
        }),
      spec: (caller) =>
        Effect.sync(() => {
          log.push(`spec ${who(caller)}`);
          return { _tag: "Spec", body: "the spec" } as Mailbox.Answer;
        }),
      uploadStream: () => Effect.die("not asked"),
      done: () => Effect.die("not asked"),
      publisher: () => Effect.die("not asked"),
      publisherMay: () => Effect.die("not asked"),
      readStream: () => Effect.die("not asked"),
    };
  };
  const fetch = GF.make({
    runner,
    models: (p, request) =>
      Effect.sync(() => {
        log.push(`models ${p.host} ${request.method} ${new URL(request.url).pathname}`);
        return new Response("from the proxy");
      }),
    fetch: async (url, init) => {
      const auth = init.headers.find(([k]) => k === "authorization")?.[1];
      sent.push({ url, auth });
      return new Response("upstream");
    },
  });
  const ask = (p: unknown, method: string, url: string) => fetch(p, new Request(url, { method }));
  return { ask, log, runners, sent };
};

describe("the sandbox Worker's default fetch", () => {
  it.effect("answers props that do not decode, or name no run, a bare 404, asking no runner", () =>
    Effect.gen(function* () {
      const w = world();
      for (const p of [{}, props({ nonce: "nonce" }), props({ nonce: "0/1" }), null]) {
        const res = yield* w.ask(p, "GET", "https://github.com/owner/repo.git/info/refs");
        expect(res.status, JSON.stringify(p)).toBe(404);
        expect(yield* Effect.promise(() => res.text())).toBe("");
      }
      expect([w.runners, w.log, w.sent]).toEqual([[], [], []]);
    }),
  );

  it.effect("sends an allowed request upstream after the run's grant, its token as granted", () =>
    Effect.gen(function* () {
      const w = world({ _tag: "Inject", credential: "read", token: "fake-read-1" });
      const url = "https://github.com/owner/repo.git/info/refs?service=git-upload-pack";
      const res = yield* w.ask(props(), "GET", url);
      expect(yield* Effect.promise(() => res.text())).toBe("upstream");
      expect(w.runners).toEqual(["fake-runner-key"]);
      expect(w.log[0]).toBe("grant fake-runner-key 1/1 Allow external");
      expect(w.sent).toEqual([{ url, auth: `Basic ${btoa("x-access-token:fake-read-1")}` }]);
    }),
  );

  it.effect("takes the job's own host to its runner's mailbox, through the run's grant", () =>
    Effect.gen(function* () {
      const w = world();
      const res = yield* w.ask(
        props({ host: "job.mergeloop.internal" }),
        "GET",
        "http://job.mergeloop.internal/jobs/self/spec",
      );
      expect(res.status).toBe(200);
      expect(yield* Effect.promise(() => res.text())).toBe("the spec");
      expect(w.log).toEqual([
        "grant fake-runner-key 1/1 Allow internal",
        "spec fake-runner-key 1/1",
      ]);
      expect(w.sent).toEqual([]);
    }),
  );

  it.effect("takes the model proxy's host to the proxy, through the run's grant", () =>
    Effect.gen(function* () {
      const w = world();
      const res = yield* w.ask(
        props({ host: "models.mergeloop.internal" }),
        "HEAD",
        "http://models.mergeloop.internal/anthropic/api/hello",
      );
      expect(res.status).toBe(200);
      expect(w.log).toEqual([
        "grant fake-runner-key 1/1 Allow internal",
        "models models.mergeloop.internal HEAD /anthropic/api/hello",
      ]);
      expect(w.sent).toEqual([]);
    }),
  );

  it.effect("refuses what the gate or the run's custody refuses, recorded, sending nothing", () =>
    Effect.gen(function* () {
      const denied = world();
      const push = "https://github.com/owner/repo.git/info/refs?service=git-receive-pack";
      expect((yield* denied.ask(props(), "GET", push)).status).toBe(403);
      expect(denied.log.some((l) => l.startsWith("denied fake-runner-key 1/1"))).toBe(true);
      const refused = world({ _tag: "Refused" });
      const fetch = "https://github.com/owner/repo.git/info/refs?service=git-upload-pack";
      expect((yield* refused.ask(props(), "GET", fetch)).status).toBe(403);
      expect([denied.sent, refused.sent]).toEqual([[], []]);
    }),
  );

  it.effect("keeps one sender a run: its response bytes leased once, another run's its own", () =>
    Effect.gen(function* () {
      const w = world();
      const npm = (nonce: string) => props({ host: "registry.npmjs.org", nonce });
      for (const [nonce, name] of [
        ["1/1", "a"],
        ["1/1", "b"],
        ["1/2", "c"],
      ] as const) {
        const res = yield* w.ask(npm(nonce), "GET", `https://registry.npmjs.org/${name}`);
        expect(yield* Effect.promise(() => res.text())).toBe("upstream");
      }
      expect(w.log.filter((l) => l.startsWith("bytes")).map((l) => l.split(" ")[2])).toEqual([
        "1/1",
        "1/2",
      ]);
      // One runner reached for each run: the first's kept for its second request.
      expect(w.runners).toEqual(["fake-runner-key", "fake-runner-key"]);
    }),
  );

  it.effect("lets the least recently used run's sender go past SENDERS: it leases anew", () =>
    Effect.gen(function* () {
      const w = world();
      const npm = (run: number) => props({ host: "registry.npmjs.org", nonce: `1/${run}` });
      const ask = (run: number) =>
        Effect.flatMap(w.ask(npm(run), "GET", `https://registry.npmjs.org/p${run}`), (res) =>
          Effect.promise(() => res.text()),
        );
      for (let run = 1; run <= GF.SENDERS + 1; run++) yield* ask(run);
      const leases = (run: number) =>
        w.log.filter((l) => l === `bytes fake-runner-key 1/${run} 67108864`).length;
      // Run 1's sender was let go: it leases anew, letting go of the least recently used, run 3's.
      // Run 2's, used just before, is kept.
      yield* ask(2);
      yield* ask(1);
      yield* ask(2);
      expect([leases(1), leases(2)]).toEqual([2, 1]);
    }),
  );
});
