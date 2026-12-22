// A run's custody, one pure step at a time: tokens minted as the phase starts, injected only while
// their window is open, and owed a revoke in the same step that closes it. Tokens here are made-up
// strings.
import { describe, expect, it } from "@effect/vitest";
import * as Custody from "../src/custody.ts";
import * as Gate from "../src/decide.ts";
import type { Props } from "../src/rows.ts";
import * as Windows from "../src/windows.ts";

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
const pub = (phase: "preparing" | "publishing" | "push", host = "github.com") =>
  props({ role: "publisher", phase, host, ...(phase === "push" ? { fork: "someone/fork" } : {}) });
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
const SPEC = decide(
  props({ host: "job.mergeloop.internal" }),
  "GET",
  "http://job.mergeloop.internal/jobs/self/spec",
);
const BAD = decide(props(), "GET", "https://github.com/owner/repo/archive/main.zip");
const BLOB = decide(
  pub("publishing", "api.github.com"),
  "POST",
  "https://api.github.com/repos/owner/repo/git/blobs",
);

const FETCHED = decide(
  pub("publishing", "job.mergeloop.internal"),
  "POST",
  "http://job.mergeloop.internal/jobs/self/fetched",
);

const READ = { token: "fake-read", expiresAt: HOUR };

/** `t` as custody owes it once closed at `now`: for `OWED_FOR_MS` at the least. */
const owedAt = (t: Custody.Token, now: number): Custody.Token => ({
  ...t,
  expiresAt: Math.max(t.expiresAt, now + Custody.OWED_FOR_MS),
});
const WRITE = { token: "fake-write", expiresAt: HOUR };
const job = () => Custody.start(props(), 0, 1e12, { read: READ });

const request = (s: Custody.State, decision: Gate.Decision, now = 0, spent = false) =>
  Custody.step(s, { _tag: "Request", decision, now, spent });

describe("a run's start", () => {
  it("needs a token for each window its phase opens, minted before its container starts", () => {
    expect(Custody.needs(props())).toEqual(["read"]);
    expect(Custody.needs(pub("preparing"))).toEqual(["read", "write"]);
    expect(Custody.needs(pub("publishing"))).toEqual(["read", "write"]);
    expect(Custody.needs(pub("push"))).toEqual(["read", "write"]);
  });

  it("holds each token from the moment its window opens", () => {
    const s = Custody.start(pub("publishing"), 0, 100, { read: READ, write: WRITE });
    expect(s.creds).toEqual({ read: { _tag: "Held", ...READ }, write: { _tag: "Held", ...WRITE } });
    expect(s.owed).toEqual([]);
  });

  it("refuses to start without a token its windows need", () => {
    expect(() => Custody.start(pub("publishing"), 0, 100, { read: READ })).toThrow(
      "no write token",
    );
  });

  it("refuses a token that would expire before its window closes", () => {
    expect(() =>
      Custody.start(props(), 0, 1e12, {
        read: { token: "fake", expiresAt: Windows.FETCH_WINDOW_MS - 1 },
      }),
    ).toThrow("expires before its window closes");
    expect(() =>
      Custody.start(pub("preparing"), 0, 100, {
        read: { token: "fake", expiresAt: 99 },
        write: WRITE,
      }),
    ).toThrow("expires before its window closes");
    // One that expires as its window closes covers it: the window is closed at that instant.
    expect(
      Custody.start(pub("preparing"), 0, 100, {
        read: { token: "fake", expiresAt: 100 },
        write: WRITE,
      }).creds.read,
    ).toMatchObject({ _tag: "Held" });
  });
});

describe("a request", () => {
  it("gets its row's token while the window is open, and none on a row without one", () => {
    const s = request(job(), SPEC).state;
    expect(request(s, FETCH).answer).toEqual({
      _tag: "Inject",
      credential: "read",
      token: "fake-read",
    });
    expect(request(job(), SPEC).answer).toEqual({ _tag: "Pass" });
  });

  it("that closes the window closes its credential and owes its token's revoke in the same step", () => {
    const left = request(job(), NPM);
    expect(left.answer).toEqual({ _tag: "Pass" });
    expect(left.state.creds.read).toEqual({ _tag: "Closed" });
    expect(left.state.owed).toEqual([READ]);
    expect(request(left.state, FETCH).answer).toEqual({ _tag: "Refused" });
  });

  it("refused by the gate still closes the fetch window", () => {
    const s = request(job(), BAD).state;
    expect(s.creds.read).toEqual({ _tag: "Closed" });
    expect(s.owed).toEqual([READ]);
  });

  it(`gets the token on the ${Windows.FETCH_USES}th use, which closes the window and owes the revoke`, () => {
    let s = job();
    let last: Custody.Grant = { _tag: "Pass" };
    for (let i = 0; i < Windows.FETCH_USES; i++) ({ state: s, answer: last } = request(s, FETCH));
    expect(last).toEqual({ _tag: "Inject", credential: "read", token: "fake-read" });
    expect(s.creds.read).toEqual({ _tag: "Closed" });
    expect(Custody.owed(s, 0)).toEqual(["fake-read"]);
    expect(request(s, FETCH).answer).toEqual({ _tag: "Refused" });
  });

  it("past the job's budget of requests, is answered over budget, and no window sees it", () => {
    const s = job();
    const over = request(s, FETCH, 0, true);
    expect(over.answer).toEqual({ _tag: "OverBudget" });
    expect(over.state).toBe(s);
    // One the gate refused is no request out: it closes the fetch window all the same.
    expect(request(s, BAD, 0, true).state.creds.read).toEqual({ _tag: "Closed" });
  });
});

describe("a window's end", () => {
  it("by its time, at the runner's tick at that instant, closes its credential and owes the revoke", () => {
    const s = Custody.step(job(), { _tag: "Tick", now: Windows.FETCH_WINDOW_MS }).state;
    expect(s.creds.read).toEqual({ _tag: "Closed" });
    expect(s.owed).toEqual([owedAt(READ, Windows.FETCH_WINDOW_MS)]);
  });

  it("by its phase's deadline, closes a read window and a write window still waiting together", () => {
    const s0 = Custody.start(pub("publishing", "api.github.com"), 0, 100, {
      read: READ,
      write: WRITE,
    });
    const s = request(s0, BLOB, 100);
    expect(s.answer).toEqual({ _tag: "Refused" });
    expect(s.state.creds).toEqual({ read: { _tag: "Closed" }, write: { _tag: "Closed" } });
    expect(s.state.owed).toEqual([owedAt(READ, 100), owedAt(WRITE, 100)]);
  });

  it("by its phase's deadline, closes a Publisher's read and write together", () => {
    const started = Custody.start(pub("publishing", "api.github.com"), 0, 100, {
      read: READ,
      write: WRITE,
    });
    // Its fetch over: the read window closes, the one for creating objects opens.
    const s0 = request(started, FETCHED).state;
    expect(request(s0, BLOB, 99).answer).toEqual({
      _tag: "Inject",
      credential: "write",
      token: "fake-write",
    });
    const s = request(s0, BLOB, 100);
    expect(s.answer).toEqual({ _tag: "Refused" });
    // The read closed at its fetched, the write at the deadline.
    expect(s.state.owed).toEqual([owedAt(READ, 0), owedAt(WRITE, 100)]);
  });

  it("when the job ends, closes every credential once", () => {
    const s = Custody.step(Custody.start(pub("publishing"), 0, 100, { read: READ, write: WRITE }), {
      _tag: "End",
      now: 0,
    }).state;
    expect(s.creds).toEqual({ read: { _tag: "Closed" }, write: { _tag: "Closed" } });
    expect(s.owed).toEqual([READ, WRITE]);
    expect(Custody.step(s, { _tag: "End", now: 0 }).state.owed).toEqual([READ, WRITE]);
  });

  it("leaves its token owed until revoked, closed still after", () => {
    let s = Custody.step(job(), { _tag: "End", now: 0 }).state;
    expect(Custody.owed(s, 0)).toEqual(["fake-read"]);
    s = Custody.step(s, { _tag: "Revoked", token: "fake-read" }).state;
    expect(Custody.owed(s, 0)).toEqual([]);
    expect(s.creds.read).toEqual({ _tag: "Closed" });
    expect(request(s, FETCH).answer).toEqual({ _tag: "Refused" });
  });

  it("clears, on one token's revoke, that token alone: another owed stays owed", () => {
    let s = Custody.start(pub("publishing"), 0, 100, { read: READ, write: WRITE });
    s = Custody.step(s, { _tag: "End", now: 0 }).state;
    s = Custody.step(s, { _tag: "Revoked", token: "fake-read" }).state;
    expect(Custody.owed(s, 0)).toEqual(["fake-write"]);
  });

  it("owes a token's revoke for an hour from its close, past its expiry by this clock; a tick then drops it", () => {
    const s = Custody.step(job(), { _tag: "End", now: 10 }).state;
    expect(Custody.owed(s, HOUR)).toEqual(["fake-read"]);
    expect(Custody.step(s, { _tag: "Tick", now: HOUR }).state.owed).toHaveLength(1);
    expect(Custody.owed(s, HOUR + 10)).toEqual([]);
    expect(Custody.step(s, { _tag: "Tick", now: HOUR + 10 }).state.owed).toEqual([]);
  });

  it("keeps a token's own expiry when GitHub gives it longer than the hour from its close", () => {
    const long = { token: "fake-read", expiresAt: 3 * HOUR };
    const s = Custody.step(Custody.start(props(), 0, 100, { read: long }), {
      _tag: "End",
      now: 10,
    }).state;
    expect(s.owed).toEqual([long]);
    expect(Custody.owed(s, 2 * HOUR)).toEqual(["fake-read"]);
  });

  it("owes nothing for a token whose window is open: a tick revokes nothing held", () => {
    const s = Custody.step(job(), { _tag: "Tick", now: 10 }).state;
    expect(s.creds.read).toMatchObject({ _tag: "Held" });
    expect(Custody.owed(s, 10)).toEqual([]);
  });
});

describe("any order of events", () => {
  /** A seeded generator, so a failure names the sequence that made it. */
  const rand = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };

  it("grants no token after its credential closed, and leaves every token held open, owed or revoked", () => {
    for (let seed = 1; seed <= 500; seed++) {
      const next = rand(seed);
      let s = Custody.start(props(), 0, 1e12, { read: READ });
      let now = 0;
      let closedAt = -1;
      /** When the token was closed: owed from then for the hour, or to its expiry if later. */
      let closedNow = -1;
      const revoked = new Set<string>();
      for (let i = 0; i < 40; i++) {
        const r = next();
        // Up to four minutes a step: a run often outlives the token's expiry and the hour after a close.
        now += Math.floor(next() * 240_000);
        const event: Custody.Event =
          r < 0.4
            ? { _tag: "Request", decision: FETCH, now, spent: next() < 0.2 }
            : r < 0.55
              ? { _tag: "Request", decision: SPEC, now, spent: false }
              : r < 0.65
                ? { _tag: "Request", decision: NPM, now, spent: next() < 0.5 }
                : r < 0.8
                  ? { _tag: "Tick", now }
                  : r < 0.9
                    ? { _tag: "Revoked", token: "fake-read" }
                    : { _tag: "End", now };
        const was = s.creds.read?._tag;
        const out = Custody.step(s, event);
        if (out.answer._tag === "Inject")
          expect(was, `seed ${seed}: a grant after its credential closed`).toBe("Held");
        if (event._tag === "Revoked" && s.owed.some((o) => o.token === event.token))
          revoked.add(event.token);
        s = out.state;
        if (s.creds.read?._tag === "Closed" && closedAt < 0) {
          closedAt = i;
          closedNow = now;
        }
        if (closedAt >= 0) expect(s.creds.read?._tag, `seed ${seed}: reopened`).toBe("Closed");
        const held = s.creds.read?._tag === "Held";
        const owed = s.owed.some((o) => o.token === "fake-read");
        expect(
          held ||
            owed ||
            revoked.has("fake-read") ||
            (closedNow >= 0 && now >= Math.max(READ.expiresAt, closedNow + Custody.OWED_FOR_MS)),
          `seed ${seed} step ${i}: the token is unaccounted for`,
        ).toBe(true);
        // Held only while its window is open.
        if (held) expect(s.run.windows[0]?.closed, `seed ${seed}`).toBe(null);
      }
    }
  });
});
