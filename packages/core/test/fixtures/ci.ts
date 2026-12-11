// The workflows the Rust's CI reader reads for `ci-shapes.test.ts` to compare against: every shape
// of `ciShapes.ts` at small sizes, and workflows mixing their pieces at random, seeded.
// `node ci.ts > ci.inputs.jsonl`, then `crates/core/tests/ci_fixtures.rs` writes `ci.rust.jsonl`.
import { SHAPES } from "./ciShapes.ts";

const out: Array<{ id: string; yaml: string }> = [];
for (const [name, shape] of Object.entries(SHAPES))
  for (const n of [0, 1, 2, 3, 5, 8, 13]) out.push({ id: `${name} ${n}`, yaml: shape(n) });

let seed = 1;
const next = () => {
  seed = (seed * 1103515245 + 12345) >>> 0;
  return seed / 2 ** 32;
};
const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(next() * xs.length)] as T;
const PIECES = [
  "defaults:\n  run:\n    working-directory: top\n",
  "  defaults:\n    working-directory: docker\n",
  "    defaults:\n      run:\n        working-directory: 'a b'\n",
  "      - run: make\n",
  "      - run: npm test\n",
  "      - run: echo hi\n",
  "      - run: echo hi; make\n",
  "      - run: gh pr view\n",
  "      - run: |\n          make a\n          make b\n",
  "      - run: |\n          if x; then\n          fi\n",
  "      - working-directory: sub\n        run: make\n",
  "      - working-directory: deploy\n        run: make\n",
  "      - run: cargo test # all\n",
  "    steps:\n",
  "  j:\n",
  "    env:\n      A: b\n",
  "# a comment\n",
];
for (let k = 0; k < 400; k++) {
  let yaml = "on: pull_request\njobs:\n  t:\n    steps:\n";
  const parts = 1 + Math.floor(next() * 14);
  for (let p = 0; p < parts; p++) yaml += pick(PIECES);
  out.push({ id: `mixed ${k}`, yaml });
}
for (const o of out) console.log(JSON.stringify(o));
