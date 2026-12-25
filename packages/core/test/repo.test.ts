import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { RepoName } from "../src/repo.ts";

// `lib.rs` has no test of `RepoName`: these pin its parsing, `Display`, `Ord` and serde form.
describe("repo", () => {
  it("parsesOwnerSlashName", () => {
    const got = (s: string) => Option.map(RepoName.parse(s), String);
    expect(got("o/r")).toEqual(Option.some("o/r"));
    expect(got(" o / r ")).toEqual(Option.some(" o / r "));
    for (const bad of ["", "o", "/r", "o/", "o/r/x", "/"]) {
      expect(Option.isNone(RepoName.parse(bad)), bad).toBe(true);
    }
  });

  it("serializesAsAStruct", () => {
    const repo = new RepoName({ owner: "o", name: "r" });
    const json = `{"owner":"o","name":"r"}`;
    expect(JSON.stringify(Schema.encodeSync(RepoName)(repo))).toBe(json);
    expect(Schema.decodeUnknownSync(RepoName)(JSON.parse(json))).toEqual(repo);
    // serde checks nothing about the strings: only `parse` does.
    expect(String(Schema.decodeUnknownSync(RepoName)({ owner: "", name: "a/b" }))).toBe("/a/b");
  });

  it("ordersByOwnerThenNameInCodePointOrder", () => {
    const repo = (owner: string, name: string) => new RepoName({ owner, name });
    const sorted = [
      repo("b", "a"),
      repo("a", "b"),
      repo("a", "\u{1F600}"),
      repo("a", "\uFFFD"),
      repo("a", "a"),
    ]
      .toSorted(RepoName.Order)
      .map(String);
    // U+FFFD sorts before U+1F600, as UTF-8 bytes do; UTF-16 units would put it after.
    expect(sorted).toEqual(["a/a", "a/b", "a/\uFFFD", "a/\u{1F600}", "b/a"]);
  });
});
