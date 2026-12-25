// The Publisher's spec and reports: decoded exactly, from text within a bound, failing closed on
// anything else; and every report the encoder makes decodes again.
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
  baseSha: null,
  update: "either",
  refs: { head: "refs/heads/feature", onto: "refs/heads/main", upstream: null },
  parts: [HASH, HASH],
};
const fix = {
  ...rebase,
  task: "fix",
  onto: null,
  update: null,
  refs: { head: "refs/pull/7/head", onto: null, upstream: null },
};
const layer = {
  ...rebase,
  upstream: C,
  baseSha: B,
  update: "rebase",
  refs: { ...rebase.refs, upstream: "refs/heads/below" },
};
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

const { task: _task, parts: _parts, ...base } = rebase;
const preparing = { ...base, phase: "preparing" };
const preparingLayer = { ...preparing, upstream: C, baseSha: B, refs: layer.refs };

const spec = (u: unknown) => Publisher.decodeSpec(JSON.stringify(u));
const refused = (u: unknown) => expect(spec(u)._tag).toBe("Invalid");

describe("a preparing phase's spec", () => {
  it("decodes a rebase's, with its base, its update and its refs, exactly as written", () => {
    for (const u of [preparing, preparingLayer])
      expect(spec(u)).toEqual({ _tag: "Decoded", value: u });
  });

  it("refuses one with a field more or less, a fix's or no base, and refs that do not match", () => {
    refused({ ...preparing, task: "rebase" });
    refused({ ...preparing, parts: [HASH] });
    const { update: _u, ...noUpdate } = preparing;
    refused(noUpdate);
    refused({ ...preparing, onto: null, refs: { ...preparing.refs, onto: null } });
    refused({ ...preparing, update: null });
    refused({ ...preparing, update: "squash" });
    refused({ ...preparing, upstream: "c".repeat(39) });
    refused({ ...preparing, head: "0".repeat(40) });
    refused({ ...preparing, repo: "o" });
    refused({ ...preparing, pr: 0 });
    refused({ ...preparing, refs: { ...preparing.refs, onto: null } });
    refused({ ...preparingLayer, refs: { ...preparingLayer.refs, upstream: null } });
    refused({ ...preparing, refs: { ...preparing.refs, onto: preparing.refs.head } });
  });

  it("names the commit a layer below's branch is pinned at exactly with an upstream", () => {
    expect(spec({ ...preparingLayer, baseSha: C })._tag).toBe("Decoded");
    refused({ ...preparingLayer, baseSha: null });
    refused({ ...preparing, baseSha: B });
    refused({ ...preparingLayer, baseSha: "B".repeat(40) });
    refused({ ...preparingLayer, baseSha: "0".repeat(40) });
    const { baseSha: _b, ...noBase } = preparingLayer;
    refused(noBase);
    refused({ ...layer, baseSha: null });
    refused({ ...fix, baseSha: B });
  });
});

describe("a preparing phase's report", () => {
  const report = (u: unknown) => Publisher.decodePrepareReport(JSON.stringify(u));

  it("is a clean replay's head, a conflict, or why it was rejected, exactly", () => {
    expect(report({ _tag: "Clean", created: A })).toEqual({
      _tag: "Decoded",
      value: { _tag: "Clean", created: A },
    });
    expect(report({ _tag: "Conflict" })).toEqual({ _tag: "Decoded", value: { _tag: "Conflict" } });
    expect(report({ _tag: "Rejected", reason: "x" })).toEqual({
      _tag: "Decoded",
      value: { _tag: "Rejected", reason: "x" },
    });
    const most = "x".repeat(Publisher.REASON_MAX);
    expect(report({ _tag: "Rejected", reason: most })).toEqual({
      _tag: "Decoded",
      value: { _tag: "Rejected", reason: most },
    });
    for (const r of [
      { _tag: "Clean", created: "0".repeat(40) },
      { _tag: "Clean" },
      { _tag: "Clean", created: A, extra: 1 },
      { _tag: "Conflict", reason: "x" },
      { _tag: "Rejected" },
      { _tag: "Rejected", reason: 1 },
      { _tag: "Rejected", reason: "" },
      { _tag: "Rejected", reason: "a\u0000b" },
      { _tag: "Rejected", reason: `${most}x` },
      { _tag: "Rejected", reason: "x", created: A },
      [],
    ])
      expect(report(r)._tag, JSON.stringify(r)).toBe("Invalid");
    expect(Publisher.decodePrepareReport("not json")._tag).toBe("Invalid");
  });

  it("decodes as the encoder writes it", () => {
    for (const r of [
      { _tag: "Clean", created: A },
      { _tag: "Conflict" },
      { _tag: "Rejected", reason: "the PR has no changes left after the rebase" },
    ] as const)
      expect(Publisher.decodePrepareReport(Publisher.encodeReport(r))).toEqual({
        _tag: "Decoded",
        value: r,
      });
  });
});

describe("a spec", () => {
  it("decodes each phase's, exactly as written", () => {
    for (const u of [rebase, fix, layer, push])
      expect(spec(u)).toEqual({ _tag: "Decoded", value: u });
  });

  it("refuses an unknown phase or task, a field more or less, and text that is not one", () => {
    refused({ ...rebase, phase: "preparing" });
    refused({ ...rebase, task: "review" });
    refused({ ...rebase, extra: 1 });
    refused({ ...push, extra: 1 });
    const { parts: _, ...noParts } = rebase;
    refused(noParts);
    const { branch: __, ...noBranch } = push;
    refused(noBranch);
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

  it("names a ref for each commit it names, and none for one it does not", () => {
    refused({ ...rebase, refs: { ...rebase.refs, onto: null } });
    refused({ ...fix, refs: { ...fix.refs, onto: "refs/heads/main" } });
    refused({ ...layer, refs: { ...layer.refs, upstream: null } });
    refused({ ...rebase, refs: { ...rebase.refs, upstream: "refs/heads/below" } });
    refused({ ...rebase, refs: { ...rebase.refs, onto: rebase.refs.head } });
    refused({ ...rebase, refs: { ...rebase.refs, sha: A } });
    refused({ ...rebase, refs: [rebase.refs.head] });
    for (const ref of ["main", "refs/main", "refs/heads/../x", "refs/heads/a:b", "refs/heads/"])
      refused({ ...rebase, refs: { ...rebase.refs, head: ref } });
  });

  it("bounds the bundle's parts", () => {
    refused({ ...rebase, parts: [] });
    refused({ ...rebase, parts: Array.from({ length: Publisher.PARTS_MAX + 1 }, () => HASH) });
    refused({ ...rebase, parts: ["d".repeat(63)] });
    refused({ ...rebase, parts: ["D".repeat(64)] });
    const most = { ...rebase, parts: Array.from({ length: Publisher.PARTS_MAX }, () => HASH) };
    expect(spec(most)._tag).toBe("Decoded");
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
    // A fork's push never goes to the repository itself.
    refused({ ...push, fork: "O/R" });
    for (const pr of [0, -1, 1.5, 2 ** 31, "7"]) refused({ ...rebase, pr });
  });

  it("takes a push's branch only as git would, and its ref only as the runner names it", () => {
    for (const branch of [
      "a:b",
      ".x",
      "x.lock",
      "a/.b",
      "a..b",
      "@",
      "HEAD",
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
    expect(Publisher.publishRef(7)).toBe("refs/mergepatrol/publish/7");
    for (const ref of ["refs/heads/feature", "refs/mergepatrol/publish/8", "refs/x/publish/7"])
      refused({ ...push, ref });
  });

  it("takes no branch name that git's own check refuses", () => {
    const names = ["feature", "a/b-c_d.e", "release/1.0", "x@y", "a.b/c", "UPPER", "a+b", "#1"];
    const refusedByGit = ["HEAD", "@", "a..b", "-x", "x.lock"];
    for (const name of [...names, ...refusedByGit]) {
      const git = spawnSync("git", ["check-ref-format", "--branch", name]).status === 0;
      if (Publisher.isBranch(name)) expect(git, name).toBe(true);
    }
    expect(names.every((n) => Publisher.isBranch(n))).toBe(true);
    expect(refusedByGit.some((n) => Publisher.isBranch(n))).toBe(false);
  });
});

describe("a report", () => {
  it("of publishing decodes a head created or a reason, exactly", () => {
    const created = { _tag: "Created", created: C };
    expect(Publisher.decodePublishReport(JSON.stringify(created))).toEqual({
      _tag: "Decoded",
      value: created,
    });
    const rejected = { _tag: "Rejected", reason: "the job's result does not sit on the base" };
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
    for (const u of [
      { _tag: "Pushed", head: "x" },
      { _tag: "Created", created: C },
      { _tag: "Rejected", reason: "" },
      { _tag: "Rejected", reason: "a\u0000b" },
      { _tag: "Rejected", reason: "x".repeat(Publisher.REASON_MAX + 1) },
      { _tag: "Rejected", reason: "r", extra: 1 },
      [],
    ])
      expect(Publisher.decodePushReport(JSON.stringify(u))._tag).toBe("Invalid");
    expect(Publisher.decodePushReport("nope")._tag).toBe("Invalid");
  });

  it("is refused past its bound, before it is parsed", () => {
    const big = `{"_tag":"Pushed","pad":"${" ".repeat(Publisher.REPORT_MAX)}"}`;
    for (const decode of [Publisher.decodePublishReport, Publisher.decodePushReport])
      expect(decode(big)).toEqual({
        _tag: "Invalid",
        reason: `the report past ${Publisher.REPORT_MAX} bytes`,
      });
  });

  it("decodes again whatever the encoder makes: a reason at the bound of characters that escape, or past it", () => {
    for (const ch of ['"', "\\", "\n", "\u0001", "é", "😀", "\u0000"])
      for (const n of [Publisher.REASON_MAX, Publisher.REASON_MAX * 3]) {
        const reason = ch.repeat(Math.ceil(n / new TextEncoder().encode(ch).length));
        for (const report of [
          { _tag: "Rejected", reason } as const,
          { _tag: "Rejected", reason } as const,
        ]) {
          const text = Publisher.encodeReport(report);
          expect(Publisher.decodePublishReport(text)._tag, `${JSON.stringify(ch)} × ${n}`).toBe(
            "Decoded",
          );
          expect(Publisher.decodePushReport(text)._tag).toBe("Decoded");
        }
      }
    const cut = Publisher.reasonWithin("x".repeat(Publisher.REASON_MAX + 100));
    expect(new TextEncoder().encode(cut).length).toBeLessThanOrEqual(Publisher.REASON_MAX);
    expect(cut).toMatch(/ … \(\d+ bytes left out\)$/);
    expect(Publisher.reasonWithin("short")).toBe("short");
    expect(Publisher.encodeReport({ _tag: "Pushed" })).toBe('{"_tag":"Pushed"}');
  });
});
