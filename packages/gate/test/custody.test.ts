// A run's custody: its windows and tokens in one record, each event one transaction. No token is
// handed over after its credential closed, and every token minted ends kept for an open window,
// owed a revoke, or revoked, whatever the order of events and wherever the runner is evicted.
// Tokens here are made-up strings.
import { describe, expect, it } from "@effect/vitest";
import * as Custody from "../src/custody.ts";
import * as Gate from "../src/decide.ts";
import type { Props } from "../src/rows.ts";

const HOUR = 3_600_000;
const props = (p: Partial<Props> = {}): Props => ({
  role: "job",
  key: "job-key",
  nonce: "nonce-1",
  host: "github.com",
  repo: "Owner/Repo",
  agent: true,
  ...p,
});
const decide = (p: Props, method: string, url: string) =>
  Gate.decide(p, { method, url, headers: [] });
const FETCH = decide(
  props(),
  "GET",
  "https://github.com/owner/repo.git/info/refs?service=git-upload-pack",
);
const NPM = decide(
  props({ host: "registry.npmjs.org" }),
  "GET",
  "https://registry.npmjs.org/left-pad",
);

const deferred = <T = void>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};

/** A run's record kept as the runner keeps it, and GitHub, both fakes. */
const world = (deadline = 1e12) => {
  const durable = { state: Custody.start(props(), 0, deadline), seq: 0 };
  const minted: Array<string> = [];
  const revoked: Array<string> = [];
  let n = 0;
  const now = { at: 0 };
  const control = {
    /** Holds the next mint until released. */
    mintGate: undefined as Promise<void> | undefined,
    revoke: "ok" as "ok" | "fail",
    mintsBegun: 0,
    /** How long a token minted lives. */
    ttl: HOUR,
  };
  const store: Custody.Store = {
    transaction: async (f) => {
      await Promise.resolve();
      const before = durable.state;
      const { state, out } = f(before);
      durable.state = state;
      durable.seq++;
      return out;
    },
    read: async () => durable.state,
  };
  const github: Custody.GitHub = {
    mint: async () => {
      control.mintsBegun++;
      if (control.mintGate !== undefined) await control.mintGate;
      const token = `fake-token-${++n}`;
      minted.push(token);
      return { token, expiresAt: now.at + control.ttl };
    },
    revoke: async (token) => {
      if (control.revoke === "fail") throw new Error("503");
      revoked.push(token);
    },
  };
  const clock: Custody.Clock = { now: () => now.at, after: () => new Promise(() => {}) };
  const custody = () => new Custody.Custody(store, github, clock);
  return { durable, minted, revoked, now, control, store, github, clock, custody };
};

describe("one step", () => {
  it("hands over a token only while its window is open, from the step that saw the request", () => {
    let s = Custody.start(props(), 0, 1e12);
    const first = Custody.step(s, { _tag: "Request", decision: FETCH, now: 0 });
    expect(first.answer).toEqual({ _tag: "Wait", credential: "read", id: 1 });
    s = first.state;
    expect(Custody.owed(s, 0)).toEqual([{ _tag: "Mint", credential: "read", id: 1 }]);
    const minted = Custody.step(s, {
      _tag: "Minted",
      credential: "read",
      id: 1,
      token: "fake-a",
      expiresAt: HOUR,
    });
    expect(minted.answer).toEqual({ _tag: "Inject", credential: "read", token: "fake-a" });
    s = minted.state;
    // The window closes: its credential with it, its token owed, in the same step.
    const left = Custody.step(s, { _tag: "Request", decision: NPM, now: 0 });
    expect(left.state.creds.read).toEqual({ _tag: "Closed" });
    expect(left.state.owed).toEqual([{ token: "fake-a", expiresAt: HOUR }]);
    expect(Custody.step(left.state, { _tag: "Request", decision: FETCH, now: 0 }).answer).toEqual({
      _tag: "Refused",
    });
    // Revoked, it stays closed: nothing marks it open again.
    const done = Custody.step(left.state, { _tag: "Revoked", token: "fake-a" }).state;
    expect(done.owed).toEqual([]);
    expect(done.creds.read).toEqual({ _tag: "Closed" });
  });

  it("owes a revoke for a token that lands after its credential closed, and hands it to no one", () => {
    let s = Custody.step(Custody.start(props(), 0, 1e12), {
      _tag: "Request",
      decision: FETCH,
      now: 0,
    }).state;
    s = Custody.step(s, { _tag: "End" }).state;
    const late = Custody.step(s, {
      _tag: "Minted",
      credential: "read",
      id: 1,
      token: "fake-b",
      expiresAt: HOUR,
    });
    expect(late.answer).toEqual({ _tag: "Refused" });
    expect(late.state.owed).toEqual([{ token: "fake-b", expiresAt: HOUR }]);
  });

  it("owes no revoke for a token past its expiry, and a tick drops one owed once it expires", () => {
    let s = Custody.start(props(), 0, 1e12);
    s = Custody.step(s, { _tag: "Request", decision: FETCH, now: 0 }).state;
    s = Custody.step(s, {
      _tag: "Minted",
      credential: "read",
      id: 1,
      token: "fake-c",
      expiresAt: 100,
    }).state;
    s = Custody.step(s, { _tag: "End" }).state;
    expect(Custody.owed(s, 99)).toEqual([{ _tag: "Revoke", token: "fake-c" }]);
    expect(Custody.owed(s, 100)).toEqual([]);
    expect(Custody.step(s, { _tag: "Tick", now: 100 }).state.owed).toEqual([]);
  });

  it("revokes nothing kept for an open window: a tick owes it nothing", () => {
    let s = Custody.start(props(), 0, 1e12);
    s = Custody.step(s, { _tag: "Request", decision: FETCH, now: 0 }).state;
    s = Custody.step(s, {
      _tag: "Minted",
      credential: "read",
      id: 1,
      token: "fake-d",
      expiresAt: HOUR,
    }).state;
    s = Custody.step(s, { _tag: "Tick", now: 10 }).state;
    expect(Custody.owed(s, 10)).toEqual([]);
    expect(s.creds.read).toMatchObject({ _tag: "Held" });
  });

  it("closes the window with its twelfth use, the token on that request and owed at once", () => {
    let s = Custody.start(props(), 0, 1e12);
    s = Custody.step(s, { _tag: "Request", decision: FETCH, now: 0 }).state;
    s = Custody.step(s, {
      _tag: "Minted",
      credential: "read",
      id: 1,
      token: "fake-e",
      expiresAt: HOUR,
    }).state;
    let last: Custody.Answer = { _tag: "Pass" };
    for (let i = 2; i <= 12; i++) {
      const r = Custody.step(s, { _tag: "Request", decision: FETCH, now: 0 });
      s = r.state;
      last = r.answer;
    }
    expect(last).toEqual({ _tag: "Inject", credential: "read", token: "fake-e" });
    expect(s.creds.read).toEqual({ _tag: "Closed" });
    expect(Custody.owed(s, 0)).toEqual([{ _tag: "Revoke", token: "fake-e" }]);
  });
});

describe("the runner's custody", () => {
  it("mints once for two requests at once, both handed the one token", async () => {
    const w = world();
    const c = w.custody();
    const [a, b] = await Promise.all([c.request(FETCH), c.request(FETCH)]);
    expect(a).toEqual({ _tag: "Inject", credential: "read", token: "fake-token-1" });
    expect(b).toEqual(a);
    expect(w.minted).toEqual(["fake-token-1"]);
  });

  it("refuses a request that comes after a close, though it began before it", async () => {
    const w = world();
    const c = w.custody();
    await c.request(FETCH);
    // Both at once: the transactions go in order, the close first.
    const [left, late] = await Promise.all([c.request(NPM), c.request(FETCH)]);
    expect(left).toEqual({ _tag: "Pass" });
    expect(late).toEqual({ _tag: "Refused" });
    await c.settled();
    expect(w.revoked).toEqual(["fake-token-1"]);
  });

  it("refuses the requests waiting on a mint the close overtook, and revokes what lands", async () => {
    const w = world();
    const gate = deferred();
    w.control.mintGate = gate.promise;
    const c = w.custody();
    const waiting = c.request(FETCH);
    while (w.control.mintsBegun === 0) await new Promise((r) => setTimeout(r, 1));
    await c.request(NPM);
    gate.resolve();
    expect(await waiting).toEqual({ _tag: "Refused" });
    await c.settled();
    expect(w.minted).toEqual(["fake-token-1"]);
    expect(w.revoked).toEqual(["fake-token-1"]);
    expect(w.durable.state.owed).toEqual([]);
  });

  it("refuses a request waiting on a mint that its credential's close made unwanted before it began", async () => {
    const w = world();
    const c = w.custody();
    const [waiting] = [c.request(FETCH), await c.request(NPM)];
    expect(await waiting).toEqual({ _tag: "Refused" });
    await c.settled();
    expect(w.revoked).toEqual(w.minted);
  });

  it("leaves a token owed when GitHub's revoke fails, refuses its window still, and revokes it on the next tick; the Rust failed the job", async () => {
    const w = world();
    const c = w.custody();
    await c.request(FETCH);
    w.control.revoke = "fail";
    await c.request(NPM);
    await c.settled();
    expect(w.durable.state.owed.map((o) => o.token)).toEqual(["fake-token-1"]);
    expect(await c.request(FETCH)).toEqual({ _tag: "Refused" });
    await c.settled();
    w.control.revoke = "ok";
    await c.tick();
    await c.settled();
    expect(w.revoked).toEqual(["fake-token-1"]);
    expect(w.durable.state.owed).toEqual([]);
  });

  it("leaves a token owed when GitHub's revoke does not answer in time", async () => {
    const w = world();
    const c = new Custody.Custody(
      w.store,
      { ...w.github, revoke: () => new Promise(() => {}) },
      { now: () => 0, after: async () => {} },
    );
    await c.request(FETCH);
    await c.end();
    await c.settled();
    expect(w.durable.state.owed.map((o) => o.token)).toEqual(["fake-token-1"]);
  });

  it("revokes a token it could not store, and hands it to no one", async () => {
    const w = world();
    let fail = false;
    const store: Custody.Store = {
      ...w.store,
      transaction: async (f) => {
        if (fail) throw new Error("storage refused the write");
        return w.store.transaction(f);
      },
    };
    const c = new Custody.Custody(
      store,
      {
        ...w.github,
        mint: async (p) => {
          const m = await w.github.mint(p);
          fail = true;
          return m;
        },
      },
      w.clock,
    );
    expect(await c.request(FETCH)).toEqual({ _tag: "Refused" });
    await c.settled();
    expect(w.revoked).toEqual(["fake-token-1"]);
  });

  it("after an eviction, revokes what was owed, and never mints again for a credential that closed", async () => {
    const w = world();
    const first = w.custody();
    await first.request(FETCH);
    w.control.revoke = "fail";
    await first.request(NPM);
    await first.settled();
    // Evicted: a new instance over the same record.
    w.control.revoke = "ok";
    const next = w.custody();
    next.activate();
    await next.settled();
    expect(w.revoked).toEqual(["fake-token-1"]);
    expect(await next.request(FETCH)).toEqual({ _tag: "Refused" });
    expect(w.minted).toEqual(["fake-token-1"]);
  });

  it("drops no successor's token when an expired one is let go", async () => {
    const w = world();
    w.control.ttl = 1_000;
    const c = w.custody();
    await c.request(FETCH);
    w.now.at = 2_000;
    // The kept token has expired: a new one is minted, and the window then closes.
    const gate = deferred();
    w.control.mintGate = gate.promise;
    const asked = c.request(FETCH);
    while (w.control.mintsBegun < 2) await new Promise((r) => setTimeout(r, 1));
    await c.request(NPM);
    gate.resolve();
    expect(await asked).toEqual({ _tag: "Refused" });
    await c.settled();
    expect(w.revoked).toEqual(["fake-token-2"]);
  });
});

/**
 * Every sequence of a mint, a close and a revoke with two requests at once, cut by an eviction
 * at each await: what each instance asks of the store or GitHub, before it is done or after.
 */
describe("an eviction at any await", { timeout: 60_000 }, () => {
  type Cut = { readonly at: number; readonly after: boolean };

  const runWith = async (cut: Cut | undefined) => {
    const w = world();
    let calls = 0;
    let dead = false;
    /** Tokens GitHub minted that the evicted instance held and had not yet stored. */
    const lostInGap: Array<string> = [];
    const hang = <T>() => new Promise<T>(() => {});
    /** One await of the first instance: past the cut, it never returns. */
    const point = async <T>(f: () => Promise<T>): Promise<T> => {
      if (dead) return hang();
      const i = calls++;
      if (cut !== undefined && i === cut.at && !cut.after) {
        dead = true;
        return hang();
      }
      const out = await f();
      if (cut !== undefined && i === cut.at && cut.after) {
        dead = true;
        return hang();
      }
      if (dead) return hang();
      return out;
    };
    const injected: Array<{ token: string; seq: number }> = [];
    let closedAt = Number.POSITIVE_INFINITY;
    const seqStore: Custody.Store = {
      transaction: (f) =>
        w.store.transaction((s) => {
          const r = f(s);
          if (s.creds.read._tag !== "Closed" && r.state.creds.read._tag === "Closed")
            closedAt = Math.min(closedAt, w.durable.seq + 1);
          const a = r.out as unknown as Custody.Answer;
          if (a._tag === "Inject") injected.push({ token: a.token, seq: w.durable.seq + 1 });
          return r;
        }),
      read: w.store.read,
    };
    const firstStore: Custody.Store = {
      transaction: (f) => point(() => seqStore.transaction(f)),
      read: () => point(() => seqStore.read()),
    };
    const firstGitHub: Custody.GitHub = {
      mint: (p) =>
        point(async () => {
          const m = await w.github.mint(p);
          return m;
        }).then((m) => m),
      revoke: (t) => point(() => w.github.revoke(t)),
    };
    const first = new Custody.Custody(firstStore, firstGitHub, w.clock);
    // An evicted instance's awaits never return: each is waited on a moment at most.
    const within = (p: Promise<unknown>) =>
      Promise.race([p.catch(() => {}), new Promise((r) => setTimeout(r, 5))]);
    await within(Promise.allSettled([first.request(FETCH), first.request(FETCH)]));
    if (!dead) await within(first.request(NPM));
    if (!dead) await within(first.end());
    if (!dead) await within(first.settled());
    // A token GitHub minted for the evicted instance, which it never stored.
    const stored = new Set([
      ...w.durable.state.owed.map((o) => o.token),
      ...(["read", "write"] as const).flatMap((c) => {
        const cred = w.durable.state.creds[c];
        return cred._tag === "Held" ? [cred.token] : [];
      }),
      ...w.revoked,
    ]);
    for (const t of w.minted) if (!stored.has(t)) lostInGap.push(t);
    // The next instance: what is owed runs; the job ends.
    const next = new Custody.Custody(seqStore, w.github, w.clock);
    next.activate();
    await next.settled();
    await next.end();
    await next.settled();
    return { w, injected, closedAt, lostInGap, calls };
  };

  it("hands over no token after its credential closed, and leaves none minted unaccounted for", async () => {
    const whole = await runWith(undefined);
    expect(whole.w.revoked).toEqual(whole.w.minted);
    let cuts = 0;
    for (let at = 0; at < whole.calls + 2; at++)
      for (const after of [false, true]) {
        const r = await runWith({ at, after });
        cuts++;
        for (const i of r.injected) expect(i.seq, `cut ${at} ${after}`).toBeLessThan(r.closedAt);
        const s = r.w.durable.state;
        expect(s.creds.read._tag, `cut ${at} ${after}`).toBe("Closed");
        // Every token minted is revoked, or owed, or was in the instance's hand alone when it
        // was evicted: the gap the design names, a token minted and not yet stored.
        for (const t of r.w.minted) {
          const accounted = r.w.revoked.includes(t) || s.owed.some((o) => o.token === t);
          expect(accounted || r.lostInGap.includes(t), `cut ${at} ${after}: ${t}`).toBe(true);
        }
        expect(r.lostInGap.length, `cut ${at} ${after}`).toBeLessThanOrEqual(1);
      }
    expect(cuts).toBeGreaterThan(10);
  });
});
