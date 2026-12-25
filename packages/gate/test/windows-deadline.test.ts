import { describe, expect, it } from "@effect/vitest";
import { decide } from "../src/decide.ts";
import type { Props } from "../src/rows.ts";
import * as Windows from "../src/windows.ts";

const cases: ReadonlyArray<{
  name: string;
  props: Props;
  method: string;
  url: string;
}> = [
  {
    name: "JobBox read",
    props: {
      role: "job",
      key: "job",
      nonce: "attempt",
      host: "github.com",
      repo: "owner/repo",
      agent: false,
    },
    method: "GET",
    url: "https://github.com/owner/repo.git/info/refs?service=git-upload-pack",
  },
  {
    name: "Publisher read",
    props: {
      role: "publisher",
      phase: "preparing",
      key: "job",
      nonce: "attempt",
      host: "github.com",
      repo: "owner/repo",
      agent: false,
    },
    method: "GET",
    url: "https://github.com/owner/repo.git/info/refs?service=git-upload-pack",
  },
  {
    name: "Publisher publishing write",
    props: {
      role: "publisher",
      phase: "publishing",
      key: "job",
      nonce: "attempt",
      host: "api.github.com",
      repo: "owner/repo",
      agent: false,
    },
    method: "POST",
    url: "https://api.github.com/repos/owner/repo/git/blobs",
  },
  {
    name: "Publisher push write",
    props: {
      role: "publisher",
      phase: "push",
      key: "job",
      nonce: "attempt",
      host: "github.com",
      repo: "owner/repo",
      fork: "fork/repo",
      agent: false,
    },
    method: "POST",
    url: "https://github.com/fork/repo.git/git-receive-pack",
  },
];

describe("windows close at their advertised deadline", () => {
  for (const c of cases) {
    it(`${c.name}: an alarm at until returns every due token for revocation`, () => {
      const run = Windows.open(c.props, 0, 100);
      const expired = Windows.expire(run, 100);
      expect(expired.closed).toHaveLength(run.windows.length);
      expect(expired.closed.every((w) => w.closed === "expired")).toBe(true);
    });

    it(`${c.name}: a request at until cannot receive a token`, () => {
      const decision = decide(c.props, { method: c.method, url: c.url, headers: [] });
      expect(decision._tag).toBe("Allow");
      const seen = Windows.see(Windows.open(c.props, 0, 100), decision, 100);
      expect(seen.inject).toBe(null);
      expect(seen.refused).toBe(true);
    });
  }

  it("the JobBox fetch timeout itself is a closing boundary", () => {
    const c = cases[0];
    if (c === undefined) throw new Error("the JobBox case must exist");
    const run = Windows.open(c.props, 0, Windows.FETCH_WINDOW_MS * 2);
    expect(Windows.expire(run, Windows.FETCH_WINDOW_MS).closed).toHaveLength(1);
  });
});
