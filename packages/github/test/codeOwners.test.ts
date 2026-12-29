import { describe, expect, it } from "@effect/vitest";
import * as CodeOwners from "../src/codeOwners.ts";

const NEBULA =
  "# Release-control files.\n\n" +
  "/.github/                   @joaquim-verges @jnsdls @furqanrydhan @cjber\n" +
  "*cloudbuild*.yaml           @joaquim-verges @jnsdls\n" +
  "/apps/                      @org/team\n" +
  "/apps/public/               # no owner\n";

describe("codeOwners", () => {
  /** The examples of GitHub's CODEOWNERS docs. */
  it("patternsMatchAsGithubDocuments", () => {
    const cases: ReadonlyArray<readonly [string, string, boolean]> = [
      ["*", "a/b.txt", true],
      ["*.js", "src/deep/app.js", true],
      ["*.js", "src/app.jsx", false],
      ["*.go", "main.go", true],
      ["/build/logs/", "build/logs/x/y.log", true],
      ["migrations/*/", "migrations/core/new.sql", true],
      ["migrations/*/", "migrations/core/deep/new.sql", true],
      ["migrations/*/", "migrations/new.sql", false],
      ["/build/logs/", "src/build/logs/y.log", false],
      ["docs/*", "docs/getting-started.md", true],
      ["docs/*", "docs/build-app/troubleshooting.md", false],
      ["apps/", "web/apps/x.ts", true],
      ["apps/", "apps", false],
      ["/docs/", "docs/a/b.md", true],
      ["/scripts/", "scripts/a.sh", true],
      ["/scripts/", "src/scripts/a.sh", false],
      ["**/logs", "build/logs/a.log", true],
      ["**/logs", "deeply/nested/logs/a.log", true],
      ["**/logs", "logs/a.log", true],
      ["/apps/github", "apps/github/a.rb", true],
      ["/apps/github", "apps/githubx/a.rb", false],
      ["*cloudbuild*.yaml", "deploy/x/noop.cloudbuild.yaml", true],
      ["/skaffold.yaml", "skaffold.yaml", true],
      ["/skaffold.yaml", "sub/skaffold.yaml", false],
    ];
    for (const [pattern, path, want] of cases) {
      expect(CodeOwners.matches(pattern, path), `${pattern} on ${path}`).toBe(want);
    }
  });

  it("anOwnedFileAwaitsOneOfItsOwners", () => {
    const owners = CodeOwners.parse("main", NEBULA);
    const workflow = [".github/workflows/maintainability.yml"];
    expect(CodeOwners.awaitsReview(owners, workflow, [])).toBe(true);
    expect(CodeOwners.awaitsReview(owners, workflow, ["someone-else"])).toBe(true);
    expect(CodeOwners.awaitsReview(owners, workflow, ["JNSDLS"])).toBe(false);
    // Every owned file needs one of its own owners.
    const both = [".github/x.yml", "cloudbuild.yaml"];
    expect(CodeOwners.awaitsReview(owners, both, ["cjber"])).toBe(true);
    expect(CodeOwners.awaitsReview(owners, both, ["jnsdls"])).toBe(false);
  });

  it("aSoleCodeOwnerAuthorAwaitsNoReview", () => {
    const owners = CodeOwners.parse(
      "main",
      "/gates/ @joaquim-verges\n/shared/ @joaquim-verges @graeme\n/team/ @joaquim-verges @org/team\n",
    );
    const gates = ["gates/onboarding.tsx"];
    expect(CodeOwners.awaitsReview(owners, gates, [], "joaquim-verges")).toBe(false);
    expect(CodeOwners.awaitsReview(owners, gates, ["merge-loop"], "JOAQUIM-VERGES")).toBe(false);
    expect(CodeOwners.awaitsReview(owners, gates, [], "cjber")).toBe(true);
    // Another eligible owner still has to approve.
    const shared = ["shared/a.ts"];
    expect(CodeOwners.awaitsReview(owners, shared, [], "joaquim-verges")).toBe(true);
    expect(CodeOwners.awaitsReview(owners, shared, ["joaquim-verges"], "joaquim-verges")).toBe(
      true,
    );
    expect(CodeOwners.awaitsReview(owners, shared, ["graeme"], "joaquim-verges")).toBe(false);
    // A team alongside the author still needs an approval.
    const team = ["team/a.ts"];
    expect(CodeOwners.awaitsReview(owners, team, [], "joaquim-verges")).toBe(true);
    expect(CodeOwners.awaitsReview(owners, team, ["teammate"], "joaquim-verges")).toBe(false);
  });

  it("filesWithoutAnOwnerAwaitNoOne", () => {
    const owners = CodeOwners.parse("main", NEBULA);
    expect(CodeOwners.awaitsReview(owners, ["src/models/postgres/user.py"], [])).toBe(false);
    // The last match wins, and it can name no owner.
    expect(CodeOwners.awaitsReview(owners, ["apps/public/a.ts"], [])).toBe(false);
  });

  it("anyApprovalCountsForATeam", () => {
    const owners = CodeOwners.parse("main", NEBULA);
    expect(CodeOwners.awaitsReview(owners, ["apps/a.ts"], [])).toBe(true);
    expect(CodeOwners.awaitsReview(owners, ["apps/a.ts"], ["ann"])).toBe(false);
  });

  // Not in the Rust suite: the Rust globs bytes, so `?` is one UTF-8 byte, not one character.
  it("aQuestionMarkIsOneByte", () => {
    expect(CodeOwners.matches("?.md", "a.md")).toBe(true);
    expect(CodeOwners.matches("?.md", "é.md")).toBe(false);
    expect(CodeOwners.matches("??.md", "é.md")).toBe(true);
  });

  // Not in the Rust suite: `str::lines` and `split_whitespace`, as Rust reads them.
  it("parseReadsLinesAsRustDoes", () => {
    const owners = CodeOwners.parse("main", "a\u0085@x # c\r\n\n#b @y\nc @z\u{FEFF}@w\n");
    expect(owners.lines).toEqual([
      ["a", ["@x"]],
      ["c", ["@z\u{FEFF}@w"]],
    ]);
  });
});
