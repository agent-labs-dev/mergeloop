// The review's six 25 MB deliveries, built straight into bytes: no string of the body is made, so
// the heap holds only what the scan makes. Each is a header, an item repeated to fill the body,
// and a footer.

/** Just under GitHub's 25 MB cap. */
export const TARGET = 25 * 1024 * 1024 - 1024;

const enc = new TextEncoder();
const BASE =
  '"installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"}';

export interface Built {
  readonly name: string;
  readonly body: Uint8Array;
  /** How many items were written. */
  readonly items: number;
}

/** `head`, then `item` joined by commas as often as fits, then `tail`. */
const fill = (name: string, head: string, item: string, tail: string): Built => {
  const h = enc.encode(head);
  const it = enc.encode(item);
  const t = enc.encode(tail);
  const n = Math.max(1, Math.floor((TARGET - h.length - t.length + 1) / (it.length + 1)));
  const body = new Uint8Array(h.length + n * (it.length + 1) - 1 + t.length);
  body.set(h, 0);
  let at = h.length;
  for (let i = 0; i < n; i++) {
    if (i > 0) body[at++] = 0x2c;
    body.set(it, at);
    at += it.length;
  }
  body.set(t, at);
  return { name, body, items: n };
};

const files = (n: number, path: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => JSON.stringify(path(i))).join(",");

export const shapes = (): ReadonlyArray<Built> => [
  // A realistic push: 20-odd commits, each with thousands of changed files.
  fill(
    "push of few commits with many files",
    `{"ref":"refs/heads/main",${BASE},"commits":[`,
    `{"id":"0123456789abcdef0123456789abcdef01234567","message":"codegen","added":[${files(18000, () => "packages/app/src/generated/module_0123456789/component_abcdef.ts")}],"removed":[],"modified":[".mergeloop/mergeloop.yml"]}`,
    "]}",
  ),
  // A thousand commits with long messages.
  fill(
    "push of a thousand commits",
    `{"ref":"refs/heads/main",${BASE},"commits":[`,
    `{"id":"0123456789abcdef0123456789abcdef01234567","distinct":true,"message":"${"Refactor module layout and update tests across packages. ".repeat(350)}","author":{"name":"Dev","email":"dev@example.com"},"added":[${files(25, (i) => `packages/service-${i}/src/feature_${i}.ts`)}],"removed":[],"modified":[".mergeloop/mergeloop.yml","package.json"]}`,
    "]}",
  ),
  // Ten thousand small commits.
  fill(
    "push of ten thousand small commits",
    `{"ref":"refs/heads/main",${BASE},"commits":[`,
    `{"id":"0123456789abcdef0123456789abcdef01234567","message":"Fix edge case in handler","author":{"name":"Dev","email":"dev@example.com"},"added":[${files(20, (i) => `src/mod_${i}/file_${i}.ts`)}],"removed":[],"modified":["README.md"]}`,
    "]}",
  ),
  // A check run with 25 MB of output text: one string, skipped.
  fill(
    "check run with a big output",
    `{"action":"completed",${BASE},"check_run":{"head_sha":"abc","output":{"text":"`,
    "x".repeat(1024),
    '"}}}',
  ),
  // A kept field written as 25 MB of escapes.
  fill("a kept string of escapes", '{"ref":"', "\\u0041".repeat(100), '"}'),
  // Hundreds of thousands of tiny commits.
  fill(
    "push of tiny commits",
    `{"ref":"refs/heads/main",${BASE},"commits":[`,
    '{"id":"a","added":["a.ts"],"removed":[],"modified":[]}',
    "]}",
  ),
];
