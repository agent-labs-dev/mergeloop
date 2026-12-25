// The credential windows: when a row's token may go onto a request, and each way a window closes.
import { describe, expect, it } from "@effect/vitest";
import * as Gate from "../src/decide.ts";
import type { Props } from "../src/rows.ts";
import * as Windows from "../src/windows.ts";

const job = (p: Partial<Props> = {}): Props => ({
  role: "job",
  key: "job-key",
  nonce: "nonce-1",
  host: "github.com",
  repo: "Owner/Repo",
  agent: true,
  ...p,
});
const publisher = (phase: "preparing" | "publishing" | "push", host = "github.com"): Props => ({
  ...job({ role: "publisher", phase, host }),
  ...(phase === "push" ? { fork: "someone/repo" } : {}),
});

const decide = (props: Props, method: string, url: string) =>
  Gate.decide(props, { method, url, headers: [] });

const FETCH = [
  "GET",
  "https://github.com/owner/repo.git/info/refs?service=git-upload-pack",
] as const;
const PACK = ["POST", "https://github.com/owner/repo.git/git-upload-pack"] as const;
const SPEC = ["GET", "http://job.mergeloop.internal/jobs/self/spec"] as const;

/** Sees each request in turn on `props`'s hosts, each at `now`. */
const seeAll = (
  run: Windows.Run,
  steps: ReadonlyArray<readonly [Props, readonly [string, string]]>,
  now = 0,
) => {
  const seen: Array<Windows.Seen> = [];
  for (const [p, [method, url]] of steps) {
    const s = Windows.see(run, decide(p, method, url), now);
    seen.push(s);
    run = s.run;
  }
  return seen;
};

describe("the JobBox's read window", () => {
  const gh = job();
  const box = job({ host: "job.mergeloop.internal" });
  const start = () => Windows.open(gh, 0, 1e12);

  it("lets the token onto the fetch of the job's repository, after its spec", () => {
    const [spec, refs, pack] = seeAll(start(), [
      [box, SPEC],
      [gh, FETCH],
      [gh, PACK],
    ]);
    expect(spec?.inject).toBe(null);
    expect([refs?.inject, pack?.inject]).toEqual(["read", "read"]);
  });

  it("closes at the first request that is not the fetch, refused or not, and never opens again", () => {
    const other = job({ host: "registry.npmjs.org" });
    const seen = seeAll(start(), [
      [gh, FETCH],
      [other, ["GET", "https://registry.npmjs.org/left-pad"]],
      [gh, FETCH],
    ]);
    expect(seen[1]?.closed.map((w) => w.closed)).toEqual(["left-fetch"]);
    expect(seen[2]).toMatchObject({ inject: null, refused: true });
    const denied = seeAll(start(), [
      [gh, ["GET", "https://github.com/owner/repo/archive/main.zip"]],
      [gh, FETCH],
    ]);
    expect(denied[0]?.closed.map((w) => w.closed)).toEqual(["left-fetch"]);
    expect(denied[1]).toMatchObject({ refused: true });
  });

  it("closes at the mailbox's other requests too: only the spec is the fetch's", () => {
    const seen = seeAll(start(), [
      [box, ["POST", "http://job.mergeloop.internal/jobs/self/done"]],
      [gh, FETCH],
    ]);
    expect(seen[1]).toMatchObject({ refused: true });
  });

  it("closes at another repository's fetch, which has no token", () => {
    const seen = seeAll(start(), [
      [gh, ["GET", "https://github.com/other/dep.git/info/refs?service=git-upload-pack"]],
      [gh, FETCH],
    ]);
    expect(seen[0]).toMatchObject({ inject: null, refused: false });
    expect(seen[1]).toMatchObject({ refused: true });
  });

  it(`lets the token onto ${Windows.FETCH_USES} requests, closing as the last goes through, and refuses the next`, () => {
    const seen = seeAll(
      start(),
      Array.from({ length: Windows.FETCH_USES + 1 }, () => [gh, PACK] as const),
    );
    expect(seen.slice(0, -1).every((s) => s.inject === "read")).toBe(true);
    expect(seen.slice(0, -2).every((s) => s.closed.length === 0)).toBe(true);
    expect(seen.at(-2)?.closed.map((w) => w.closed)).toEqual(["uses"]);
    expect(seen.at(-1)).toMatchObject({ inject: null, refused: true, closed: [] });
  });

  it("never outlives the job's deadline", () => {
    const run = Windows.open(gh, 0, 100);
    expect(run.windows[0]?.until).toBe(100);
    expect(Windows.see(run, decide(gh, ...FETCH), 100)).toMatchObject({ refused: true });
  });

  it(`closes ${Windows.FETCH_WINDOW_MS / 60_000} minutes after it opened`, () => {
    const run = Windows.open(gh, 1_000, 1e12);
    expect(Windows.see(run, decide(gh, ...FETCH), 999 + Windows.FETCH_WINDOW_MS).inject).toBe(
      "read",
    );
    // Closed at the instant: a request then gets no token.
    const late = Windows.see(run, decide(gh, ...FETCH), 1_000 + Windows.FETCH_WINDOW_MS);
    expect(late).toMatchObject({ inject: null, refused: true });
    expect(late.closed.map((w) => w.closed)).toEqual(["expired"]);
    expect(Windows.expire(run, 1_000 + Windows.FETCH_WINDOW_MS).closed.length).toBe(1);
  });

  it("closes when the job ends", () => {
    const ended = Windows.end(start());
    expect(ended.closed.map((w) => w.closed)).toEqual(["ended"]);
    expect(Windows.see(ended.run, decide(gh, ...FETCH), 0)).toMatchObject({ refused: true });
    expect(Windows.end(ended.run).closed).toEqual([]);
  });
});

describe("a window's token goes only onto its own rows' requests", () => {
  const allow = (row: string, credential: "read" | "write"): Gate.Decision => ({
    _tag: "Allow",
    row,
    method: "POST",
    url: "https://github.com/someone/repo.git/git-receive-pack",
    headers: [],
    credential,
    length: null,
  });

  it("not onto another row of the same credential", () => {
    const run = Windows.open(publisher("publishing"), 0, 100);
    expect(Windows.see(run, allow("P2", "write"), 0)).toMatchObject({
      inject: null,
      refused: true,
    });
  });

  it("not onto its row asking for another credential", () => {
    const run = Windows.open(publisher("publishing"), 0, 100);
    expect(Windows.see(run, allow("P3", "read"), 0)).toMatchObject({ inject: null, refused: true });
  });
});

describe("a Publisher's windows", () => {
  const mailbox = (phase: "preparing" | "publishing" | "push") =>
    publisher(phase, "job.mergeloop.internal");
  const FETCHED = ["POST", "http://job.mergeloop.internal/jobs/self/fetched"] as const;
  const BLOB = ["POST", "https://api.github.com/repos/owner/repo/git/blobs"] as const;
  const PUSH = ["POST", "https://github.com/someone/repo.git/git-receive-pack"] as const;

  it("reads until it reports fetched, and not after", () => {
    const p = publisher("preparing");
    const seen = seeAll(Windows.open(p, 0, 100), [
      [p, FETCH],
      [p, PACK],
      [mailbox("preparing"), FETCHED],
      [p, FETCH],
    ]);
    expect(seen.map((s) => s.inject)).toEqual(["read", "read", null, null]);
    expect(seen[2]?.closed.map((w) => w.closed)).toEqual(["fetched"]);
    expect(seen[3]).toMatchObject({ refused: true });
  });

  it("reads until its phase's deadline", () => {
    const p = publisher("preparing");
    const run = Windows.open(p, 0, 100);
    expect(Windows.see(run, decide(p, ...FETCH), 99).inject).toBe("read");
    expect(Windows.see(run, decide(p, ...FETCH), 100)).toMatchObject({ refused: true });
  });

  const REPORT = ["POST", "http://job.mergeloop.internal/jobs/self/files/result.json"] as const;

  for (const phase of ["preparing", "publishing"] as const)
    it(`creates objects while ${phase} only from its fetched to its report, and to its deadline`, () => {
      const api = publisher(phase, "api.github.com");
      const box = mailbox(phase);
      const seen = seeAll(Windows.open(api, 0, 100), [
        [api, BLOB],
        [box, FETCHED],
        [api, BLOB],
        [box, REPORT],
        [api, BLOB],
      ]);
      expect(seen.map((s) => [s.inject, s.refused])).toEqual([
        [null, true],
        [null, false],
        ["write", false],
        [null, false],
        [null, true],
      ]);
      // The read window closes, and this one opens, on the one fetched; the report closes it, its
      // token to be revoked.
      expect(seen[1]?.closed.map((w) => [w.credential, w.closed])).toEqual([["read", "fetched"]]);
      expect(seen[3]?.closed.map((w) => [w.credential, w.closed])).toEqual([["write", "reported"]]);
      const open = seen[2]?.run as Windows.Run;
      expect(Windows.see(open, decide(api, ...BLOB), 100)).toMatchObject({ refused: true });
    });

  it("closes the waiting window on a report before fetched, and fetched never reopens one", () => {
    const api = publisher("preparing", "api.github.com");
    const box = mailbox("preparing");
    // Reported first: the window that waits closes then, its token to be revoked.
    const early = seeAll(Windows.open(api, 0, 100), [
      [box, REPORT],
      [box, FETCHED],
      [api, BLOB],
    ]);
    expect(early[0]?.closed.map((w) => [w.credential, w.closed])).toEqual([["write", "reported"]]);
    expect(early[2]).toMatchObject({ inject: null, refused: true });
    // Run out at its deadline while waiting: a fetched after it opens nothing.
    const late = Windows.expire(Windows.open(api, 0, 100), 100);
    expect(late.closed.map((w) => [w.credential, w.closed])).toEqual([
      ["read", "expired"],
      ["write", "expired"],
    ]);
    const after = seeAll(late.run, [
      [box, FETCHED],
      [api, BLOB],
    ]);
    expect(after[1]).toMatchObject({ inject: null, refused: true });
  });

  it("closes on a report only the windows that close on one", () => {
    // A preparing run's read window stays open past a report made before its fetched.
    const p = publisher("preparing");
    const reported = seeAll(Windows.open(p, 0, 100), [
      [mailbox("preparing"), REPORT],
      [p, FETCH],
    ]);
    expect(reported[1]?.inject).toBe("read");
    // A push step's write window stays open past a report.
    const push = publisher("push");
    const pushed = seeAll(Windows.open(push, 0, 100), [
      [mailbox("push"), REPORT],
      [push, PUSH],
    ]);
    expect(pushed[1]?.inject).toBe("write");
  });

  it("creates objects in no run but a preparing or publishing Publisher's", () => {
    expect(Windows.open(job(), 0, 100).windows.map((w) => w.rows)).toEqual([["1"]]);
    expect(Windows.open(publisher("push"), 0, 100).windows.map((w) => w.rows)).toEqual([
      ["P1"],
      ["P2"],
    ]);
    for (const phase of ["preparing", "publishing"] as const)
      expect(
        Windows.open(publisher(phase), 0, 100).windows.map((w) => w.rows),
        phase,
      ).toEqual([["P1"], ["P3"]]);
  });

  it("pushes to the fork only in its push step", () => {
    const p = publisher("push");
    expect(Windows.see(Windows.open(p, 0, 100), decide(p, ...PUSH), 0).inject).toBe("write");
    expect(Windows.open(p, 0, 100).windows.map((w) => w.rows)).toEqual([["P1"], ["P2"]]);
  });

  it("closes every window when the job ends", () => {
    const p = publisher("publishing");
    expect(Windows.end(Windows.open(p, 0, 100)).closed.map((w) => w.closed)).toEqual([
      "ended",
      "ended",
    ]);
  });
});
