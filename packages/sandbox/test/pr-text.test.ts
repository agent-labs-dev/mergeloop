// The PR's title and body, as the job's spec says them: read with GitHub's record of the PR, kept on
// the derived job, cut at GitHub's own limits, never between the halves of a surrogate pair.
import { describe, expect, it } from "@effect/vitest";
import * as J from "../src/job.ts";
import { requestOf } from "./support/request.ts";

const pr = (title: string, body: string): J.Pr => ({
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "head0",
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
  it("are kept as GitHub has them, at their bounds", () => {
    expect(derived("Fix the lane", "It moves.\n")).toMatchObject({
      title: "Fix the lane",
      body: "It moves.\n",
    });
    const t = "t".repeat(J.TITLE_MAX);
    const b = "b".repeat(J.BODY_MAX);
    expect(derived(t, b)).toMatchObject({ title: t, body: b });
  });

  it("are cut past them", () => {
    const d = derived("t".repeat(J.TITLE_MAX + 5), "b".repeat(J.BODY_MAX + 5));
    expect(d.title.length).toBe(J.TITLE_MAX);
    expect(d.body.length).toBe(J.BODY_MAX);
  });

  it("are never cut between the halves of a surrogate pair", () => {
    const at = "t".repeat(J.TITLE_MAX - 1);
    const d = derived(`${at}😀more`, "");
    expect(d.title).toBe(at);
    expect(J.cut(`ab😀`, 3)).toBe("ab");
    expect(J.cut(`ab😀`, 4)).toBe("ab😀");
    expect(J.cut("abc", 3)).toBe("abc");
  });
});
