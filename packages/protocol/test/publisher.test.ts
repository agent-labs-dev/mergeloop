// The Publisher's spec and reports: decoded exactly, from text within a bound, failing closed on
// anything else.
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { Publisher } from "../src/index.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const HASH = "d".repeat(64);

const rebase = {
  phase: "publishing",
  repo: "o/r",
  pr: 7,
  task: "rebase",
  head: A,
  onto: B,
  upstream: null,
  update: "either",
  fetch: [
    { ref: "refs/heads/main", sha: B },
    { ref: "refs/heads/feature", sha: A },
  ],
  parts: [HASH, HASH],
};
const fix = { ...rebase, task: "fix", onto: null, update: null, fetch: [rebase.fetch[1]] };
const push = {
  phase: "push",
  repo: "o/r",
  pr: 7,
  fork: "someone/r",
  branch: "feature",
  before: A,
  after: C,
  ref: "refs/mergepatrol/publish/7",
};

const spec = (u: unknown) => Publisher.decodeSpec(JSON.stringify(u));
const refused = (u: unknown) => expect(spec(u)._tag).toBe("Invalid");

describe("a spec", () => {
  it("decodes each phase's, exactly as written", () => {
    for (const u of [rebase, fix, push, { ...rebase, upstream: C, update: "rebase" }])
      expect(spec(u)).toEqual({ _tag: "Decoded", value: u });
  });

  it("refuses an unknown phase or task, a field more or less, and text that is not one", () => {
    refused({ ...rebase, phase: "preparing" });
    refused({ ...rebase, task: "review" });
    refused({ ...rebase, extra: 1 });
    const { parts: _, ...noParts } = rebase;
    refused(noParts);
    refused([rebase]);
    expect(Publisher.decodeSpec("not json")._tag).toBe("Invalid");
    expect(
      Publisher.decodeSpec(JSON.stringify({ ...rebase, pad: "x".repeat(Publisher.SPEC_MAX) })),
    ).toEqual({ _tag: "Invalid", reason: `the spec past ${Publisher.SPEC_MAX} bytes` });
  });

  it("takes only full, lowercase, non-zero hex ids", () => {
    for (const id of ["a".repeat(39), "A".repeat(40), "0".repeat(40), `${"a".repeat(40)}\n`, 7])
      for (const field of ["head", "onto"]) refused({ ...rebase, [field]: id });
    expect(spec({ ...rebase, head: "e".repeat(64) })._tag).toBe("Decoded");
    refused({ ...push, before: "0".repeat(40) });
    refused({ ...push, after: push.before });
  });

  it("holds a fix to no base, and a rebase to its base and update", () => {
    refused({ ...fix, onto: B });
    refused({ ...fix, update: "rebase" });
    refused({ ...fix, upstream: C });
    refused({ ...rebase, onto: null });
    refused({ ...rebase, update: null });
    refused({ ...rebase, update: "squash" });
  });

  it("bounds what it fetches and the bundle's parts", () => {
    refused({ ...rebase, fetch: [] });
    refused({
      ...rebase,
      fetch: Array.from({ length: 4 }, (_, i) => ({ ref: `refs/heads/b${i}`, sha: A })),
    });
    refused({ ...rebase, fetch: [rebase.fetch[0], rebase.fetch[0]] });
    for (const ref of ["main", "refs/main", "refs/heads/../x", "refs/heads/a:b", "refs/heads/"])
      refused({ ...rebase, fetch: [{ ref, sha: A }] });
    refused({ ...rebase, fetch: [{ ref: "refs/heads/main", sha: A, extra: 1 }] });
    refused({ ...rebase, parts: [] });
    refused({ ...rebase, parts: Array.from({ length: Publisher.PARTS_MAX + 1 }, () => HASH) });
    refused({ ...rebase, parts: ["d".repeat(63)] });
    refused({ ...rebase, parts: ["D".repeat(64)] });
    expect(
      spec({ ...rebase, parts: Array.from({ length: Publisher.PARTS_MAX }, () => HASH) })._tag,
    ).toBe("Decoded");
  });

  it("checks the repository and the fork as the gate does, and the PR's number", () => {
    for (const repo of [
      "o",
      "o/r/x",
      "-o/r",
      "o/..",
      "o/.",
      "o r/x",
      "o/r!",
      `${"o".repeat(40)}/r`,
    ])
      refused({ ...rebase, repo });
    refused({ ...push, fork: "../r" });
    for (const pr of [0, -1, 1.5, 2 ** 31, "7"]) refused({ ...rebase, pr });
  });

  it("takes a push's branch only as git would, without a colon, and its ref outside refs/heads", () => {
    for (const branch of [
      "a:b",
      ".x",
      "x.lock",
      "a/.b",
      "a..b",
      "@",
      "-x",
      "x/",
      "x.",
      "a//b",
      "a@{b",
      "a b",
      "a~b",
      "a^b",
      "a*b",
      "a?b",
      "a[b",
      "a\\b",
      "x".repeat(256),
      "",
    ])
      refused({ ...push, branch });
    refused({ ...push, ref: "refs/heads/feature" });
    refused({ ...push, ref: "refs/x" });
  });

  it("takes no branch name that git's own check refuses", () => {
    const names = [
      "feature",
      "a/b-c_d.e",
      "release/1.0",
      "x@y",
      "a.b/c",
      "UPPER",
      "a+b",
      "a=b",
      "#1",
      "a!b",
      "a,b",
    ];
    for (const name of names) {
      const git = spawnSync("git", ["check-ref-format", "--branch", name]).status === 0;
      if (Publisher.isBranch(name)) expect(git, name).toBe(true);
    }
    expect(names.every((n) => Publisher.isBranch(n))).toBe(true);
  });
});

describe("a report", () => {
  it("of publishing decodes a head created or a reason, exactly", () => {
    const created = { _tag: "Created", created: C };
    expect(Publisher.decodePublishReport(JSON.stringify(created))).toEqual({
      _tag: "Decoded",
      value: created,
    });
    const rejected = {
      _tag: "Rejected",
      reason: "the job's result does not sit on the base branch",
    };
    expect(Publisher.decodePublishReport(JSON.stringify(rejected))).toEqual({
      _tag: "Decoded",
      value: rejected,
    });
    for (const u of [
      { _tag: "Created", created: "0".repeat(40) },
      { _tag: "Created", created: C, commits: [C] },
      { _tag: "Rejected", reason: "" },
      { _tag: "Rejected", reason: "a\u0000b" },
      { _tag: "Rejected", reason: "x".repeat(Publisher.REASON_MAX + 1) },
      { _tag: "Pushed" },
      {},
    ])
      expect(Publisher.decodePublishReport(JSON.stringify(u))._tag).toBe("Invalid");
  });

  it("of a push decodes pushed or a reason, exactly", () => {
    expect(Publisher.decodePushReport('{"_tag":"Pushed"}')).toEqual({
      _tag: "Decoded",
      value: { _tag: "Pushed" },
    });
    expect(Publisher.decodePushReport('{"_tag":"Rejected","reason":"the fork moved"}')._tag).toBe(
      "Decoded",
    );
    for (const text of [
      '{"_tag":"Pushed","head":"x"}',
      '{"_tag":"Created","created":"x"}',
      "[]",
      "nope",
    ])
      expect(Publisher.decodePushReport(text)._tag).toBe("Invalid");
  });
});
