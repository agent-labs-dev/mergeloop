import { describe, expect, it } from "@effect/vitest";
import { MAX, verifyFromCi } from "../src/ci.ts";

/** This repo's own CI: a `run: |` block, then one-line steps. */
const CI = `name: ci

on:
  pull_request:
  push:
    branches: [main]

jobs:
  check:
    runs-on: ubuntu-24.04
    services:
      postgres:
        image: postgres:17-alpine
    steps:
      - uses: actions/checkout@v7
      - name: ui
        working-directory: ui
        run: |
          corepack enable
          pnpm install --frozen-lockfile
          pnpm check
      - run: cargo fmt --all --check
      - run: cargo test --workspace --locked
`;

const files = (yaml: string): Array<readonly [string, string]> => [["ci.yml", yaml]];

/** A pull request workflow with one job, whose steps are `steps`. */
const steps = (steps: string): Array<readonly [string, string]> =>
  files(`on: pull_request\njobs:\n  check:\n    steps:\n${steps}`);

describe("ci", () => {
  it("aBlockJoinsItsLinesAndAOneLineStepKeepsItsOwn", () => {
    expect(verifyFromCi(files(CI))).toEqual([
      "cd ui && corepack enable && pnpm install --frozen-lockfile && pnpm check",
      "cargo fmt --all --check",
      "cargo test --workspace --locked",
    ]);
  });

  it("aStepRunsFromTheWorkingDirectoryItsJobDefaultsTo", () => {
    const yaml = `on: pull_request
jobs:
  ui:
    defaults:
      run:
        working-directory: ui
    steps:
      - run: pnpm check
  core:
    steps:
      - run: cargo test
`;
    expect(verifyFromCi(files(yaml))).toEqual(["cd ui && pnpm check", "cargo test"]);
  });

  it("aWorkflowThatNeverRunsOnAPullRequestIsNoCheckOfItsOwn", () => {
    const deploy = `on:
  push:
    tags: [v*]
jobs:
  ship:
    steps:
      - run: cargo install cargo-release
`;
    expect(verifyFromCi(files(deploy))).toEqual([]);
  });

  it("aCommandThatNeedsCiIsLeftOut", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: cargo test --target \${{ matrix.target }}
      - run: cargo publish
      - run: kubectl apply -f deploy
      - run: echo done
      - run: cargo test -p core
`;
    expect(verifyFromCi(files(yaml))).toEqual(["cargo test -p core"]);
  });

  it("aBlockThatHoldsControlFlowIsLeftOut", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: |
          if [ -f Cargo.toml ]; then
            cargo test
          fi
`;
    expect(verifyFromCi(files(yaml))).toEqual([]);
  });

  it("aBlockWhoseCommandGoesOnPastItsLineIsLeftOut", () => {
    for (const open of ["test 1 = 1 &&", "test 1 = 2 ||", "cargo test |", "cargo test \\"]) {
      const yaml = `on: pull_request\njobs:\n  check:\n    steps:\n      - run: |\n          ${open}\n          test 2 = 2\n      - run: cargo fmt --check\n`;
      expect(verifyFromCi(files(yaml)), open).toEqual(["cargo fmt --check"]);
    }
  });

  it("aBlockWithAHeredocIsLeftOutRatherThanJoined", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: |
          python3 - <<'PY'
          assert (1 == 1)
          PY
      - run: cargo test
`;
    expect(verifyFromCi(files(yaml))).toEqual(["cargo test"]);
  });

  it("aFoldedBlockIsLeftOutRatherThanSplitIntoCommands", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: >-
          cargo test
          --workspace
      - run: cargo fmt --check
`;
    expect(verifyFromCi(files(yaml))).toEqual(["cargo fmt --check"]);
  });

  it("oneCommandFromTwoWorkflowsIsKeptOnceAndTheListIsBounded", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: cargo test
      - run: cargo clippy
      - run: cargo fmt --check
      - run: cargo build
      - run: cargo doc
      - run: cargo audit
`;
    const many = [...files(yaml), ["second.yml", yaml] as const];
    const commands = verifyFromCi(many);
    expect(commands.length).toBe(MAX);
    expect(commands[0]).toBe("cargo test");
  });

  it("aFileThatIsNotAWorkflowIsNoCheck", () => {
    expect(verifyFromCi([["ci.txt", CI]])).toEqual([]);
  });

  it("anInlineCommentDoesNotHideTheChecksAfterIt", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: |
          true # setup finished
          test 1 = 2
`;
    expect(verifyFromCi(files(yaml))).toEqual(["true && test 1 = 2"]);
  });

  it("aStatusMessageDoesNotDiscardTheCheckAfterIt", () => {
    const yaml = `on: pull_request
jobs:
  check:
    steps:
      - run: |
          echo "starting"
          cargo test
`;
    expect(verifyFromCi(files(yaml))).toEqual(['echo "starting" && cargo test']);
  });

  // Not in the Rust suite. Each expected value below was produced by running the Rust
  // `verify_from_ci` on the same input.

  // Rust measures indents with `str::len`, in UTF-8 bytes: three U+3000 are 9 bytes, past the
  // block's 8, so the line belongs to the block. Counted in UTF-16 units it would end it.
  it("measuresIndentsInUtf8Bytes", () => {
    expect(
      verifyFromCi(
        steps(
          "      - run: |\n          cargo test\n\u3000\u3000\u3000cargo build\n      - run: cargo doc\n",
        ),
      ),
    ).toEqual(["cargo test && cargo build", "cargo doc"]);
  });

  // Whitespace is Rust's: U+0085 trims, U+FEFF does not, the reverse of JavaScript's `trim`.
  it("trimsUnicodeWhiteSpaceAsRustDoes", () => {
    expect(verifyFromCi(steps("      - run:\u0085cargo test\u0085\n"))).toEqual(["cargo test"]);
    expect(verifyFromCi(steps("      - run: \uFEFFcargo test\n"))).toEqual(["\uFEFFcargo test"]);
  });

  it("readsCrlfLineEndings", () => {
    expect(
      verifyFromCi(
        steps(
          "      - run: |\n          cargo test\n          cargo doc\n      - run: cargo fmt\n",
        ).map(([path, yaml]) => [path, yaml.replaceAll("\n", "\r\n")] as const),
      ),
    ).toEqual(["cargo test && cargo doc", "cargo fmt"]);
  });

  // The Rust reads workflows line by line, not with a YAML parser, so YAML's own meanings do not
  // apply: these pin what it does instead.
  it("readsLinesNotYaml", () => {
    // Anchors are not resolved: an alias step has no command, and an anchor stays in the text.
    expect(
      verifyFromCi(
        steps("      - &t\n        run: cargo test\n      - *t\n      - run: &c cargo doc\n"),
      ),
    ).toEqual(["cargo test", "&c cargo doc"]);
    // `pull_request` anywhere counts, even in a comment of a push-only workflow.
    expect(
      verifyFromCi(
        files(
          "# not a pull_request workflow\non: push\njobs:\n  c:\n    steps:\n      - run: cargo test\n",
        ),
      ),
    ).toEqual(["cargo test"]);
    // `on:` is never read as a key, so YAML 1.1's `on` = `true` cannot matter.
    expect(
      verifyFromCi(
        files("true:\n  pull_request:\njobs:\n  c:\n    steps:\n      - run: make test\n"),
      ),
    ).toEqual(["make test"]);
    // A duplicate `run:` key: the later one wins.
    expect(verifyFromCi(steps("      - run: cargo test\n        run: cargo doc\n"))).toEqual([
      "cargo doc",
    ]);
    // Non-string scalars stay as written.
    expect(
      verifyFromCi(steps("      - run: 123\n      - run: true\n        working-directory: 1.0\n")),
    ).toEqual(["123", "cd 1.0 && true"]);
    // A list nested in a step does not start a step.
    expect(
      verifyFromCi(
        steps(
          "      - run: cargo test\n        with:\n          - a\n          - b\n      - run: cargo doc\n",
        ),
      ),
    ).toEqual(["cargo test", "cargo doc"]);
  });

  it("unquotesAOneLineScalar", () => {
    expect(
      verifyFromCi(
        steps(
          '      - run: \'it\'\'s\'\n      - run: "a \\"b\\" c\\\\d"\n      - name: x\n        run: "cargo test" # comment\n',
        ),
      ),
    ).toEqual(["it's", 'a "b" c\\d', '"cargo test" # comment']);
  });

  it("stripsAnInlineCommentOnlyOutsideQuotesAndEscapes", () => {
    expect(
      verifyFromCi(
        steps(
          '      - run: |\n          a \'x # y\' # c\n          b "q\\" # r" #s\n          c\\#d\n          e#f\n',
        ),
      ),
    ).toEqual(['a \'x # y\' && b "q\\" # r" && c\\#d && e#f']);
  });

  // The Rust matches its lists as substrings and prefixes, so these go too.
  it("leavesOutWhatItsSubstringListsCatch", () => {
    expect(
      verifyFromCi(
        steps(
          "      - run: cargo test --release\n      - run: |\n          dotnet build\n          dotnet test\n      - run: GH_X=1 make\n",
        ),
      ),
    ).toEqual(["GH_X=1 make"]);
    // Lowercasing is Unicode's: the Kelvin sign is `k`.
    expect(verifyFromCi(steps("      - run: \u212Aubectl get\n      - run: KUBECTL x\n"))).toEqual(
      [],
    );
    // An `echo` piped on is kept; a lone `printf` is not.
    expect(verifyFromCi(steps("      - run: echo hi | tee x\n      - run: printf x\n"))).toEqual([
      "echo hi | tee x",
    ]);
  });
});
