// The sender: each row's token goes onto the requests its window allows, and onto none of the
// nearest that it does not; every refusal is answered with its reason and recorded. GitHub and the
// clock are fakes; every token is a made-up string.
import { describe, expect, it } from "@effect/vitest";
import * as Custody from "../src/custody.ts";
import type { Denial } from "../src/decide.ts";
import type { Props } from "../src/rows.ts";
import * as Send from "../src/send.ts";
import * as Windows from "../src/windows.ts";

const REPO = "Owner/Repo";
const props = (p: Partial<Props>): Props => ({
  role: "job",
  key: "job-key",
  nonce: "nonce-1",
  host: "github.com",
  repo: REPO,
  agent: true,
  ...p,
});
const pub = (phase: "preparing" | "publishing" | "push", host: string) =>
  props({ role: "publisher", phase, host, ...(phase === "push" ? { fork: "someone/fork" } : {}) });

const basic = (token: string) => `Basic ${btoa(`x-access-token:${token}`)}`;

/** A run of `runProps`'s container: its record, GitHub, budgets and upstream all fakes. */
const harness = (
  runProps: Props,
  o: {
    deadline?: number;
    requests?: number;
    denials?: number;
    bytes?: number;
    lease?: number;
  } = {},
) => {
  // Minted as the phase starts, before the container does.
  const tokens = Object.fromEntries(
    Custody.needs(runProps).map((c) => [c, { token: `fake-${c}-1`, expiresAt: 3_600_000 }]),
  );
  let state = Custody.start(runProps, 0, o.deadline ?? 1_000_000, tokens);
  let now = 0;
  const log: Array<string> = [];
  const sent: Array<{ url: string; auth: string | undefined; redirect: string }> = [];
  const inits: Array<{ body: unknown; length: number | null }> = [];
  const denials: Array<Denial> = [];
  let requests = o.requests ?? 1_000;
  /** The response bytes the runner still has to lease, honoured to the byte. */
  let bytes = o.bytes ?? 1e12;
  const leased: Array<number> = [];
  let revoke: "ok" | "fail" = "ok";
  let answer: (url: string) => Response = () => new Response("ok");
  let runnerCalls = 0;
  /** Every call to a port, in order. */
  const ports: Array<string> = [];
  /** The runner: one transaction per event, then the revokes the record owes, run after it. */
  const apply = (e: Custody.Event) => {
    const r = Custody.step(state, e);
    state = r.state;
    for (const token of Custody.owed(state, now)) {
      log.push(`revoke ${token}`);
      if (revoke === "ok") state = Custody.step(state, { _tag: "Revoked", token }).state;
    }
    return r.answer;
  };
  const deps: Send.Deps = {
    grant: async (decision, external) => {
      runnerCalls++;
      ports.push("grant");
      const answer = apply({ _tag: "Request", decision, now, spent: external && requests <= 0 });
      if (external && (answer._tag === "Pass" || answer._tag === "Inject")) requests--;
      return answer;
    },
    budgets: {
      responseBytes: async (n) => {
        ports.push("responseBytes");
        leased.push(n);
        if (bytes < n) return false;
        bytes -= n;
        return true;
      },
      denied: async (d) => {
        ports.push("denied");
        runnerCalls++;
        denials.push(d);
        return denials.length <= (o.denials ?? 1_000);
      },
    },
    fetch: async (url, init) => {
      ports.push("fetch");
      const auth = init.headers.find(([n]) => n === "authorization")?.[1];
      sent.push({ url, auth, redirect: init.redirect });
      inits.push({ body: init.body, length: init.length });
      log.push(`fetch ${url}`);
      return answer(url);
    },
    ...(o.lease === undefined ? {} : { lease: o.lease }),
  };
  const send = Send.sender(deps);
  return {
    sent,
    inits,
    denials,
    log,
    leased,
    ports,
    state: () => state,
    runnerCalls: () => runnerCalls,
    send,
    ask: (p: unknown, method: string, url: string, headers: Record<string, string> = {}) =>
      send(
        p,
        new Request(url, {
          method,
          headers,
          ...(method === "POST" ? { body: "0000" } : {}),
        }),
      ),
    set: (x: { now?: number; revoke?: "ok" | "fail"; answer?: (url: string) => Response }) => {
      if (x.now !== undefined) now = x.now;
      if (x.revoke !== undefined) revoke = x.revoke;
      if (x.answer !== undefined) answer = x.answer;
    },
    end: async () => {
      apply({ _tag: "End", now });
    },
  };
};

const GH = props({});
const BOX = props({ host: "job.mergeloop.internal" });
const REFS = "https://github.com/owner/repo.git/info/refs?service=git-upload-pack";
const PACK = "https://github.com/owner/repo.git/git-upload-pack";

describe("row 1: the job's fetch, with the read token", () => {
  it("is injected as the Rust's job sends it, on the job's repository, after the spec", async () => {
    const h = harness(GH);
    expect((await h.ask(BOX, "GET", "http://job.mergeloop.internal/jobs/self/spec")).status).toBe(
      200,
    );
    expect((await h.ask(GH, "GET", REFS)).status).toBe(200);
    expect((await h.ask(GH, "POST", PACK)).status).toBe(200);
    expect(h.sent.map((s) => s.auth)).toEqual([
      undefined,
      basic("fake-read-1"),
      basic("fake-read-1"),
    ]);
    expect(h.denials).toEqual([]);
  });

  it("is not injected on another repository's fetch, and the container's own is not sent", async () => {
    const h = harness(GH);
    const other = "https://github.com/other/dep.git/info/refs?service=git-upload-pack";
    await h.ask(GH, "GET", other, { authorization: "Basic made-up" });
    expect(h.sent).toEqual([{ url: other, auth: undefined, redirect: "manual" }]);
  });

  it("is not injected on another host of GitHub's", async () => {
    const h = harness(GH);
    await h.ask(
      props({ host: "api.github.com" }),
      "GET",
      "https://api.github.com/repos/owner/repo",
    );
    expect(h.sent.map((s) => s.auth)).toEqual([undefined]);
  });

  it("is not sent on another path of the repository: refused, and recorded", async () => {
    const h = harness(GH);
    const res = await h.ask(GH, "GET", "https://github.com/owner/repo/archive/main.zip");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("refused (route)");
    expect(h.sent).toEqual([]);
    expect(h.denials.map((d) => d.reason)).toEqual(["route"]);
  });

  it("does not follow a redirect: the container gets it, and the request that follows it gets no token", async () => {
    const h = harness(GH);
    const away = "https://codeload.github.com/owner/repo/legacy.tar.gz/main";
    h.set({ answer: () => new Response(null, { status: 302, headers: { location: away } }) });
    const res = await h.ask(GH, "GET", REFS);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(away);
    expect(h.sent).toEqual([{ url: REFS, auth: basic("fake-read-1"), redirect: "manual" }]);
    h.set({ answer: () => new Response("ok") });
    await h.ask(props({ host: "codeload.github.com" }), "GET", away);
    expect(h.sent[1]).toEqual({ url: away, auth: undefined, redirect: "manual" });
  });

  it("is owed a revoke in the step the job leaves its fetch, revoked, and refused after", async () => {
    const h = harness(GH);
    await h.ask(GH, "GET", REFS);
    await h.ask(
      props({ host: "registry.npmjs.org" }),
      "GET",
      "https://registry.npmjs.org/left-pad",
    );
    expect(h.state().creds.read).toEqual({ _tag: "Closed" });
    expect(h.log).toContain("revoke fake-read-1");
    const res = await h.ask(GH, "GET", REFS);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("refused (window)");
    expect(h.sent.length).toBe(2);
    expect(h.denials.map((d) => d.reason)).toEqual(["window"]);
  });

  it("is refused once revoked, even when GitHub's revoke failed", async () => {
    const h = harness(GH);
    await h.ask(GH, "GET", REFS);
    h.set({ revoke: "fail" });
    await h.ask(BOX, "POST", "http://job.mergeloop.internal/jobs/self/done");
    expect(h.state().owed.map((o) => o.token)).toEqual(["fake-read-1"]);
    expect((await h.ask(GH, "POST", PACK)).status).toBe(403);
    expect(h.sent.filter((s) => s.auth !== undefined).length).toBe(1);
  });

  it(`is refused at the end of its window's ${Windows.FETCH_WINDOW_MS / 60_000} minutes`, async () => {
    const h = harness(GH);
    await h.ask(GH, "GET", REFS);
    h.set({ now: Windows.FETCH_WINDOW_MS });
    expect((await h.ask(GH, "POST", PACK)).status).toBe(403);
    expect(h.log).toContain("revoke fake-read-1");
  });

  it(`is revoked once the ${Windows.FETCH_USES}th request is sent on, not waiting for its answer to end`, async () => {
    const h = harness(GH);
    for (let i = 1; i < Windows.FETCH_USES; i++) await h.ask(GH, "POST", PACK);
    // The last one's answer stays open: GitHub took the token as the request began.
    let finish = () => {};
    h.set({
      answer: () =>
        new Response(
          new ReadableStream({
            start(c) {
              finish = () => c.close();
            },
          }),
        ),
    });
    const last = await h.ask(GH, "POST", PACK);
    expect(h.sent.at(-1)?.auth).toBe(basic("fake-read-1"));
    expect(h.log).toContain("revoke fake-read-1");
    finish();
    await last.text();
    expect((await h.ask(GH, "POST", PACK)).status).toBe(403);
  });

  it("is refused once the job has ended", async () => {
    const h = harness(GH);
    await h.ask(GH, "GET", REFS);
    await h.end();
    expect((await h.ask(GH, "POST", PACK)).status).toBe(403);
    expect(h.log).toContain("revoke fake-read-1");
  });
});

describe("P1: a Publisher's fetch, with the read token", () => {
  const P = pub("preparing", "github.com");
  const MAIL = pub("preparing", "job.mergeloop.internal");

  it("is injected until it reports fetched, and refused after", async () => {
    const h = harness(P);
    await h.ask(P, "GET", REFS);
    await h.ask(MAIL, "POST", "http://job.mergeloop.internal/jobs/self/fetched");
    expect((await h.ask(P, "POST", PACK)).status).toBe(403);
    expect(h.sent.map((s) => s.auth)).toEqual([basic("fake-read-1"), undefined]);
    expect(h.log).toContain("revoke fake-read-1");
  });

  it("is refused at its phase's deadline", async () => {
    const h = harness(P, { deadline: 100 });
    h.set({ now: 100 });
    expect((await h.ask(P, "GET", REFS)).status).toBe(403);
    expect(h.sent).toEqual([]);
  });
});

describe("P2: the push to a fork, with the write token", () => {
  const P = pub("push", "github.com");
  const PUSH = "https://github.com/someone/fork.git/git-receive-pack";

  it("is injected on the fork's receive-pack in the push step", async () => {
    const h = harness(P);
    await h.ask(P, "POST", PUSH);
    expect(h.sent).toEqual([{ url: PUSH, auth: basic("fake-write-1"), redirect: "manual" }]);
  });

  it("is not sent to the job's own repository, nor in any other phase", async () => {
    const h = harness(P);
    expect(
      (await h.ask(P, "POST", "https://github.com/owner/repo.git/git-receive-pack")).status,
    ).toBe(403);
    const pub2 = pub("publishing", "github.com");
    const g = harness(pub2);
    expect((await g.ask(pub2, "POST", PUSH)).status).toBe(403);
    expect([...h.sent, ...g.sent]).toEqual([]);
  });
});

describe("P3: object creation, with the write token", () => {
  const P = pub("publishing", "api.github.com");
  const BLOBS = "https://api.github.com/repos/owner/repo/git/blobs";

  it("is injected as Bearer on the job's repository's blobs, while publishing", async () => {
    const h = harness(P);
    const box = pub("publishing", "job.mergeloop.internal");
    await h.ask(box, "POST", "http://job.mergeloop.internal/jobs/self/fetched");
    await h.ask(P, "POST", BLOBS);
    expect(h.sent.filter((s) => s.url === BLOBS)).toEqual([
      { url: BLOBS, auth: "Bearer fake-write-1", redirect: "manual" },
    ]);
  });

  it("is not sent to a ref, nor to another repository", async () => {
    const h = harness(P);
    expect(
      (await h.ask(P, "POST", "https://api.github.com/repos/owner/repo/git/refs")).status,
    ).toBe(403);
    expect(
      (await h.ask(P, "POST", "https://api.github.com/repos/other/repo/git/blobs")).status,
    ).toBe(403);
    expect(h.sent).toEqual([]);
    expect(h.denials.map((d) => d.reason)).toEqual(["route", "route"]);
  });

  it("is refused at the phase's deadline, and once the job ended", async () => {
    const h = harness(P, { deadline: 100 });
    h.set({ now: 100 });
    expect((await h.ask(P, "POST", BLOBS)).status).toBe(403);
    const g = harness(P);
    await g.ask(P, "POST", BLOBS);
    await g.end();
    expect((await g.ask(P, "POST", BLOBS)).status).toBe(403);
    expect(g.log).toContain("revoke fake-write-1");
  });
});

describe("the job's budgets", () => {
  it("refuses a request past the budget of requests, recorded", async () => {
    const h = harness(GH, { requests: 1 });
    await h.ask(GH, "GET", REFS);
    const res = await h.ask(GH, "POST", PACK);
    expect(res.status).toBe(429);
    expect(h.denials.map((d) => d.reason)).toEqual(["budget"]);
  });

  it("answers 429 past the budget of denials", async () => {
    const h = harness(GH, { denials: 1 });
    const bad = "https://github.com/owner/repo/archive/main.zip";
    expect((await h.ask(GH, "GET", bad)).status).toBe(403);
    expect((await h.ask(GH, "GET", bad)).status).toBe(429);
  });

  it("cuts a body past the budget of response bytes", async () => {
    const h = harness(GH, { bytes: 0 });
    const res = await h.ask(GH, "GET", REFS);
    await expect(res.text()).rejects.toThrow(/response bytes/);
  });

  it("cancels upstream's body when it cuts it", async () => {
    const h = harness(GH, { bytes: 0 });
    let cancelled = false;
    const body = () =>
      new ReadableStream<Uint8Array>({
        pull: (c) => c.enqueue(new Uint8Array(1)),
        cancel: () => {
          cancelled = true;
        },
      });
    h.set({ answer: () => new Response(body()) });
    await expect((await h.ask(GH, "GET", REFS)).text()).rejects.toThrow(/response bytes/);
    expect(cancelled).toBe(true);
  });

  it("spends response bytes from one pool for the job: 97 one-byte answers take one lease", async () => {
    const h = harness(props({ host: "registry.npmjs.org" }));
    h.set({ answer: () => new Response("x") });
    const npm = props({ host: "registry.npmjs.org" });
    for (let i = 0; i < 97; i++)
      expect(await (await h.ask(npm, "GET", `https://registry.npmjs.org/p${i}`)).text()).toBe("x");
    expect(h.leased).toEqual([64 * 1024 ** 2]);
  });

  it("takes a lease of the size it asks for, and as many as a body crosses", async () => {
    const h = harness(props({ host: "registry.npmjs.org" }), { lease: 10, bytes: 30 });
    h.set({ answer: () => new Response("x".repeat(25)) });
    const npm = props({ host: "registry.npmjs.org" });
    expect(await (await h.ask(npm, "GET", "https://registry.npmjs.org/a")).text()).toBe(
      "x".repeat(25),
    );
    expect(h.leased).toEqual([10, 10, 10]);
    // 30 leased, 25 spent: the next 6 bytes need a lease the runner no longer has.
    h.set({ answer: () => new Response("y".repeat(6)) });
    await expect((await h.ask(npm, "GET", "https://registry.npmjs.org/b")).text()).rejects.toThrow(
      /response bytes/,
    );
  });

  it("counts neither requests nor response bytes on the mailbox, the proxy or the bundle's parts", async () => {
    const h = harness(GH, { requests: 0, bytes: 0 });
    const res = await h.ask(BOX, "POST", "http://job.mergeloop.internal/jobs/self/done");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok");
    expect(h.leased).toEqual([]);
  });

  it("past the budget of denials, refuses with no call to the runner at all", async () => {
    const h = harness(GH, { denials: 1 });
    const bad = "https://github.com/owner/repo/archive/main.zip";
    expect((await h.ask(GH, "GET", bad)).status).toBe(403);
    expect((await h.ask(GH, "GET", bad)).status).toBe(429);
    const calls = h.runnerCalls();
    expect((await h.ask(GH, "GET", bad)).status).toBe(429);
    expect(h.runnerCalls()).toBe(calls);
  });
});

describe("a request's body", () => {
  it("is refused on a GET or a HEAD that says it has one, a length or chunked, before custody sees it", async () => {
    for (const [method, headers] of [
      ["GET", { "content-length": "100" }],
      ["HEAD", { "content-length": "1" }],
      ["GET", { "transfer-encoding": "chunked" }],
    ] as const) {
      const h = harness(GH);
      const res = await h.ask(BOX, method, "http://job.mergeloop.internal/jobs/self/spec", headers);
      expect(res.status, method).toBe(403);
      expect(h.sent).toEqual([]);
      expect(h.denials.map((d) => d.reason)).toEqual(["header"]);
      // Refused, it still closes the fetch window: custody saw it as refused.
      expect(h.state().run.windows[0]?.closed).toBe("left-fetch");
    }
  });

  it("goes with no length on a GET, even one that says its length is 0", async () => {
    const h = harness(GH);
    await h.ask(GH, "GET", REFS, { "content-length": "0" });
    expect(h.inits).toEqual([{ body: null, length: null }]);
  });

  it("goes with its length on a POST", async () => {
    const h = harness(GH);
    await h.ask(GH, "POST", PACK, { "content-length": "4" });
    expect(h.inits[0]?.length).toBe(4);
    expect(h.inits[0]?.body).toBeInstanceOf(ReadableStream);
  });

  it("is cancelled on a refusal", async () => {
    const h = harness(GH);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await h.send(
      GH,
      new Request("https://github.com/owner/repo.git/git-receive-pack", {
        method: "POST",
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(403);
    expect(cancelled).toBe(true);
  });
});

describe("what upstream answers", () => {
  it("reaches the container as upstream sent it: its bytes, and the headers that say how they are encoded", async () => {
    const h = harness(GH);
    const gz = new Uint8Array([0x1f, 0x8b, 8, 0, 1, 2, 3]);
    h.set({
      answer: () =>
        new Response(gz, { headers: { "content-encoding": "gzip", "content-length": "7" } }),
    });
    const res = await h.ask(GH, "GET", REFS);
    expect(res.headers.get("content-encoding")).toBe("gzip");
    expect(res.headers.get("content-length")).toBe("7");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(gz);
  });
});

describe("props that do not decode", () => {
  it("get a bare 404, and touch nothing: no custody, no denial", async () => {
    const h = harness(GH);
    const res = await h.ask({ bad: true }, "GET", REFS);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
    expect(h.runnerCalls()).toBe(0);
    expect(h.state().run.windows[0]?.closed).toBe(null);
  });
});

describe("a refusal's record", () => {
  it("keeps at most 256 characters of its path", async () => {
    const npm = props({ host: "registry.npmjs.org" });
    const h = harness(npm, { requests: 0 });
    const res = await h.ask(npm, "GET", `https://registry.npmjs.org/${"a".repeat(400)}`);
    expect(res.status).toBe(429);
    expect(h.denials.map((d) => [d.reason, d.path.length])).toEqual([["budget", 256]]);
  });
});

describe("a grant and its fetch", () => {
  it("have no call to any port between them: what custody granted is what goes out", async () => {
    const h = harness(GH);
    await h.ask(GH, "GET", REFS);
    expect(h.ports).toEqual(["grant", "fetch"]);
  });

  it("past the budget of requests: no window sees it, nothing goes out, 429 recorded", async () => {
    const h = harness(GH, { requests: 0 });
    const res = await h.ask(GH, "GET", REFS);
    expect(res.status).toBe(429);
    expect(h.state().run.windows[0]).toMatchObject({ uses: 0, closed: null });
    expect(h.sent).toEqual([]);
    expect(h.denials.map((d) => d.reason)).toEqual(["budget"]);
  });
});

describe("response bytes asked for at once", () => {
  it("by 97 responses together: each that found the pool empty asks, and every body is served", async () => {
    const npm = props({ host: "registry.npmjs.org" });
    const h = harness(npm);
    h.set({ answer: () => new Response("x") });
    const answers = await Promise.all(
      Array.from({ length: 97 }, (_, i) => h.ask(npm, "GET", `https://registry.npmjs.org/p${i}`)),
    );
    const texts = await Promise.all(answers.map((r) => r.text()));
    expect(texts.every((t) => t === "x")).toBe(true);
    expect(h.leased.length).toBeGreaterThan(0);
    expect(h.leased.length).toBeLessThanOrEqual(97);
    // The pool they filled serves what follows.
    const asked = h.leased.length;
    expect(await (await h.ask(npm, "GET", "https://registry.npmjs.org/after")).text()).toBe("x");
    expect(h.leased).toHaveLength(asked);
  });

  /** Two responses of one run, each lease answered as the test says, by the call that asked. */
  const two = (body = "ok") => {
    const npm = props({ host: "registry.npmjs.org" });
    const asked: Array<{
      readonly call: string;
      readonly answer: (ok: boolean) => void;
      readonly fail: (e: Error) => void;
    }> = [];
    const send = Send.sender<string>({
      grant: async () => ({ _tag: "Pass" }),
      budgets: {
        responseBytes: (_n, call) =>
          new Promise<boolean>((answer, fail) => asked.push({ call, answer, fail })),
        denied: async () => true,
      },
      fetch: async () => new Response(body),
      lease: 10,
    });
    const ask = (call: string) =>
      send(npm, new Request(`https://registry.npmjs.org/${call}`), call);
    /** Lets the streams' pulls run until `done`; fails if it never holds. */
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
      if (!done()) throw new Error("the condition never held");
    };
    /** The `i`th lease asked for; fails if it was not. */
    const lease = (i: number) => {
      const asked_ = asked[i];
      if (asked_ === undefined) throw new Error(`no lease ${i} was asked for`);
      return asked_;
    };
    return { asked, ask, until, lease };
  };

  it("by two responses, each asks with its own call: the first's failing leaves the second's", async () => {
    const t = two();
    const a = await t.ask("A");
    const b = await t.ask("B");
    const bodies = [a.text(), b.text()];
    await t.until(() => t.asked.length === 2);
    expect(t.asked.map((x) => x.call)).toEqual(["A", "B"]);
    t.lease(0).fail(new Error("A hung up"));
    await expect(bodies[0]).rejects.toThrow("A hung up");
    t.lease(1).answer(true);
    expect(await bodies[1]).toBe("ok");
  });

  it("answered no while another's lease filled the pool, goes on from the pool", async () => {
    const t = two();
    const bodies = [(await t.ask("A")).text(), (await t.ask("B")).text()];
    await t.until(() => t.asked.length === 2);
    t.lease(0).answer(true);
    expect(await bodies[0]).toBe("ok");
    t.lease(1).answer(false);
    expect(await bodies[1]).toBe("ok");
  });

  it("by two responses, both granted: the two leases add up in the pool", async () => {
    const t = two("x".repeat(6));
    const bodies = [(await t.ask("A")).text(), (await t.ask("B")).text()];
    await t.until(() => t.asked.length === 2);
    // Each takes 6 of its 10: the pool keeps 8, enough for a third without a lease.
    t.lease(0).answer(true);
    expect(await bodies[0]).toBe("x".repeat(6));
    t.lease(1).answer(true);
    expect(await bodies[1]).toBe("x".repeat(6));
    let third: string | undefined;
    void (await t.ask("C")).text().then((x) => {
      third = x;
    });
    await t.until(() => third !== undefined || t.asked.length > 2);
    expect([third, t.asked.length]).toEqual(["x".repeat(6), 2]);
  });
});

describe("the bodies a refusal leaves", () => {
  it("are cancelled on the bare 404 too", async () => {
    const h = harness(GH);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await h.send(
      { bad: true },
      new Request(PACK, { method: "POST", body, duplex: "half" } as RequestInit),
    );
    expect(res.status).toBe(404);
    expect(cancelled).toBe(true);
  });

  it("go with no length on a HEAD, even one that says its length is 0", async () => {
    const npm = props({ host: "registry.npmjs.org" });
    const h = harness(npm);
    await h.ask(npm, "HEAD", "https://registry.npmjs.org/left-pad", { "content-length": "0" });
    expect(h.inits).toEqual([{ body: null, length: null }]);
  });
});

describe("past the budget of denials", () => {
  const npm = props({ host: "registry.npmjs.org" });
  const NPM = "https://registry.npmjs.org/left-pad";
  const BAD = "https://github.com/owner/repo/archive/main.zip";

  it("refuses a request to a credential the runner refused, with no call; a grantable one still asks", async () => {
    const h = harness(GH, { denials: 1 });
    await h.ask(GH, "GET", REFS);
    await h.ask(npm, "GET", NPM);
    expect((await h.ask(GH, "GET", REFS)).status).toBe(403);
    expect((await h.ask(GH, "GET", BAD)).status).toBe(429);
    const calls = h.runnerCalls();
    expect((await h.ask(GH, "GET", REFS)).status).toBe(429);
    expect(h.runnerCalls()).toBe(calls);
    expect((await h.ask(npm, "GET", NPM)).status).toBe(200);
    expect(h.runnerCalls()).toBe(calls + 1);
  });

  it("refuses a request out once the budget of requests is spent, with no call; an internal one still asks", async () => {
    const h = harness(npm, { requests: 1, denials: 0 });
    expect((await h.ask(npm, "GET", NPM)).status).toBe(200);
    expect((await h.ask(npm, "GET", NPM)).status).toBe(429);
    const calls = h.runnerCalls();
    expect((await h.ask(npm, "GET", NPM)).status).toBe(429);
    expect(h.runnerCalls()).toBe(calls);
    const box = await h.ask(BOX, "POST", "http://job.mergeloop.internal/jobs/self/done");
    expect(box.status).toBe(200);
    expect(h.runnerCalls()).toBe(calls + 1);
  });
});

describe("a lease the runner refuses", () => {
  it("adds no bytes: the next response, however small, is cut too", async () => {
    const npm = props({ host: "registry.npmjs.org" });
    const h = harness(npm, { lease: 10, bytes: 0 });
    h.set({ answer: () => new Response("x") });
    for (const path of ["a", "b"])
      await expect(
        (await h.ask(npm, "GET", `https://registry.npmjs.org/${path}`)).text(),
      ).rejects.toThrow(/response bytes/);
  });
});

describe("each request's call", () => {
  it("reaches every dependency the request reaches, and fetch gets the request's signal", async () => {
    const npm = props({ host: "registry.npmjs.org" });
    const seen: Array<string> = [];
    const signals: Array<AbortSignal> = [];
    const send = Send.sender<string>({
      grant: async (_decision, _external, call) => {
        seen.push(`grant ${call}`);
        // The run's custody refuses the third request's window.
        if (call === "fifth") return { _tag: "OverBudget" };
        return call === "third" ? { _tag: "Refused" } : { _tag: "Pass" };
      },
      budgets: {
        responseBytes: async (_n, call) => {
          seen.push(`responseBytes ${call}`);
          return true;
        },
        denied: async (_d, call) => {
          seen.push(`denied ${call}`);
          return true;
        },
      },
      fetch: async (_url, init, call) => {
        seen.push(`fetch ${call}`);
        signals.push(init.signal);
        return new Response("ok");
      },
      lease: 1,
    });
    const hangUp = new AbortController();
    const req = new Request("https://registry.npmjs.org/left-pad", { signal: hangUp.signal });
    expect(await (await send(npm, req, "first")).text()).toBe("ok");
    const out = new Request("https://example.com/", {});
    expect((await send(npm, out, "second")).status).toBe(403);
    const refused = new Request("https://registry.npmjs.org/left-pad");
    expect((await send(npm, refused, "third")).status).toBe(403);
    // A later response asks its own leases.
    const later = new Request("https://registry.npmjs.org/left-pad");
    expect(await (await send(npm, later, "fourth")).text()).toBe("ok");
    // Past the budget of requests by custody's answer.
    const over = new Request("https://registry.npmjs.org/left-pad");
    expect((await send(npm, over, "fifth")).status).toBe(429);
    expect(seen).toEqual([
      "grant first",
      "fetch first",
      "responseBytes first",
      "responseBytes first",
      "grant second",
      "denied second",
      "grant third",
      "denied third",
      "grant fourth",
      "fetch fourth",
      "responseBytes fourth",
      "responseBytes fourth",
      "grant fifth",
      "denied fifth",
    ]);
    expect(signals[0]?.aborted).toBe(false);
    hangUp.abort();
    expect(signals[0]?.aborted).toBe(true);
  });
});
