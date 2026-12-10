import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { GitHub } from "../src/GitHub.ts";
import { repo, type Scripted, serve } from "./support/fake.ts";

// `#` is valid in a Git branch name. It must reach GitHub as part of the path,
// rather than becoming a fragment which HTTP never sends.
const branch = "topic#42";

const cases: ReadonlyArray<{
  readonly name: string;
  readonly call: (gh: GitHub["Service"]) => Effect.Effect<unknown, unknown>;
  readonly responses: ReadonlyArray<Scripted>;
  readonly index: number;
  readonly path: string;
}> = [
  {
    name: "branchShaPreservesTheWholeBranchName",
    call: (gh) => gh.branchSha(repo(), branch),
    responses: [[200, "", '{"object":{"sha":"head"}}']],
    index: 0,
    path: `/repos/o/r/git/ref/heads/${branch}`,
  },
  {
    name: "comparePreservesBothRefNames",
    call: (gh) => gh.behind(repo(), "base#1", branch),
    responses: [[200, "", '{"behind_by":0}']],
    index: 0,
    path: `/repos/o/r/compare/base#1...${branch}`,
  },
  {
    name: "rulesetsPreserveTheWholeBranchName",
    call: (gh) => gh.branchRules(repo(), branch),
    responses: [
      [200, "", "[]"],
      [404, "", "{}"],
    ],
    index: 0,
    path: `/repos/o/r/rules/branches/${branch}`,
  },
  {
    name: "classicProtectionPreservesTheWholeBranchName",
    call: (gh) => gh.branchRules(repo(), branch),
    responses: [
      [200, "", "[]"],
      [404, "", "{}"],
    ],
    index: 1,
    path: `/repos/o/r/branches/${branch}/protection/required_status_checks`,
  },
  {
    name: "deleteBranchTargetsTheWholeBranchName",
    call: (gh) => gh.deleteBranch(repo(), branch),
    responses: [[204, "", null]],
    index: 0,
    path: `/repos/o/r/git/refs/heads/${branch}`,
  },
  {
    name: "fastForwardBranchTargetsTheWholeBranchName",
    call: (gh) => gh.fastForwardBranch(repo(), branch, "head"),
    responses: [[200, "", "{}"]],
    index: 0,
    path: `/repos/o/r/git/refs/heads/${branch}`,
  },
];

describe("branch URLs", () => {
  for (const c of cases) {
    it.effect(c.name, () =>
      Effect.gen(function* () {
        const fake = serve(c.responses);
        yield* GitHub.use(c.call).pipe(Effect.provide(fake.layer));
        const url = new URL(fake.calls[c.index]?.url ?? "https://missing.invalid");
        expect(decodeURIComponent(url.pathname)).toBe(c.path);
        expect(url.hash).toBe("");
      }),
    );
  }
});
