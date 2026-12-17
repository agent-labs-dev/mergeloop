// The PR's title and body, as the job's spec says them: read with GitHub's record of the PR, kept on
// the derived job, cut at GitHub's own limits, never between the halves of a surrogate pair.
import { describe, expect, it } from "@effect/vitest";
import * as J from "../src/job.ts";
import { requestOf } from "./support/request.ts";

const pr = (title: string, body: string): J.Pr => ({
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title,
  body,
});
const derived = (title: string, body: string) => {
  const d = J.derive(requestOf("fix"), pr(title, body));
  if (d._tag !== "Job") throw new Error(d.reason);
  return d.job;
};

describe("the PR's title and body", () => {
  it("are kept as GitHub has them, at their bounds in bytes of UTF-8", () => {
    expect([J.TITLE_MAX, J.BODY_MAX]).toEqual([1024, 65_536]);
    expect(derived("Fix the lane", "It moves.\n")).toMatchObject({
      title: "Fix the lane",
      body: "It moves.\n",
    });
    const t = "t".repeat(J.TITLE_MAX);
    const b = "b".repeat(J.BODY_MAX);
    expect(derived(t, b)).toMatchObject({ title: t, body: b });
  });

  it("are cut past them, in bytes, where a character ends", () => {
    const d = derived("t".repeat(J.TITLE_MAX + 5), "漢".repeat(J.BODY_MAX));
    expect(d.title.length).toBe(J.TITLE_MAX);
    expect(J.bytesOf(d.body)).toBe(J.BODY_MAX - (J.BODY_MAX % 3));
    expect(d.body).toBe("漢".repeat(Math.floor(J.BODY_MAX / 3)));
  });

  it("are cut never inside a character, a surrogate pair's or a three-byte one's", () => {
    expect(J.cut("ab😀", 3)).toBe("ab");
    expect(J.cut("ab😀", 5)).toBe("ab");
    expect(J.cut("ab😀", 6)).toBe("ab😀");
    expect(J.cut("abＡ", 4)).toBe("ab");
    expect(J.cut("abＡ", 5)).toBe("abＡ");
    expect(J.cut("abc", 3)).toBe("abc");
  });

  it("hold no NUL and no lone surrogate: each is U+FFFD", () => {
    expect(J.cut("a\u0000b", 10)).toBe("a\uFFFDb");
    expect(J.cut("a\ud800b", 10)).toBe("a\uFFFDb");
    expect(J.cut("a\udc00", 10)).toBe("a\uFFFD");
    expect(derived("t\u0000", "b\ud83d").body).toBe("b\uFFFD");
    expect(derived("t\u0000", "b").title).toBe("t\uFFFD");
  });
});
