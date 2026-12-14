// Workflows that grow one construct the CI reader reads, each by `n`: the shapes `ci-shapes.test.ts`
// holds to linear time and output, and `ci.ts` sends through the Rust's reader at small `n`.
const head = "on: pull_request\njobs:\n  t:\n";
const steps = "    steps:\n";

export const SHAPES: Record<string, (n: number) => string> = {
  // A workflow's default directory, as long as the steps under it are many.
  "a workflow's default directory, steps a checkout cannot run": (n) =>
    `on: pull_request\ndefaults:\n  run:\n    working-directory: ${"A".repeat(8 * n)}\njobs:\n  t:\n${steps}${"      - run: $(x)\n".repeat(n)}`,
  "a workflow's default directory, one step again and again": (n) =>
    `on: pull_request\ndefaults:\n  working-directory: ${"a".repeat(8 * n)}\n${head}${steps}${"      - run: make\n".repeat(n)}`,
  "a job's default directory, then steps, again and again": (n) =>
    `on: pull_request\njobs:\n${`  t:\n    defaults:\n      run:\n        working-directory: ${"d".repeat(64)}\n${steps}      - run: make\n      - run: make test\n`.repeat(n)}`,
  "a step's own directory, long, on every step": (n) =>
    `${head}${steps}${`      - working-directory: ${"w".repeat(64)}\n        run: make\n`.repeat(n)}`,
  "env and a matrix, repeated": (n) =>
    `${head}    strategy:\n      matrix:\n        os: [${"linux, ".repeat(n)}mac]\n    env:\n${"      K: v\n".repeat(n)}${steps}      - run: make\n`,
  "a long run, again on every step": (n) =>
    `${head}${steps}${`      - run: npm test -- ${"x".repeat(64)}\n`.repeat(n)}`,
  "a block run, again on every step": (n) =>
    `${head}${steps}${"      - run: |\n          make a\n          make b # done\n".repeat(n)}`,
  "a default directory per job, falling in": (n) =>
    `on: pull_request\njobs:\n${Array.from({ length: n }, (_, i) => `  j${i}:\n${" ".repeat(4 + (i % 8))}defaults:\n${" ".repeat(6 + (i % 8))}working-directory: d${i}\n    steps:\n      - run: make ${i % 3}\n`).join("")}`,
  "steps each their own command": (n) =>
    `${head}${steps}${Array.from({ length: n }, (_, i) => `      - run: make t${i}\n`).join("")}`,
  "a default directory that needs CI, then good steps": (n) =>
    `on: pull_request\ndefaults:\n  working-directory: ${"x".repeat(4 * n)}/docker\n${head}${steps}${"      - run: make\n".repeat(n)}`,
};
