// Writes `handed.inputs.jsonl`: files a job could hand back, for the Rust's own readers of them
// (`crates/executor/tests/handed_fixtures.rs`) and `Handed.check` to read alike. Every field of
// every object of a result and a review given twice, with the same value and another; unknown
// keys given twice; nesting about the reader's bound; and the lexical edges. Run by
// `regenerate.sh`.

/** An object as ordered pairs: a key may come twice. */
class Obj {
  readonly pairs: Array<[string, unknown]>;
  constructor(pairs: Array<[string, unknown]>) {
    this.pairs = pairs;
  }
}
/** A value written as is. */
class Raw {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}

const dump = (v: unknown): string =>
  v instanceof Obj
    ? `{${v.pairs.map(([k, x]) => `${JSON.stringify(k)}:${dump(x)}`).join(",")}}`
    : v instanceof Raw
      ? v.text
      : Array.isArray(v)
        ? `[${v.map(dump).join(",")}]`
        : JSON.stringify(v);

const line = () =>
  new Obj([
    ["number", 1],
    ["kind", "added"],
    ["text", "x"],
    ["hot", true],
  ]);
const finding = () =>
  new Obj([
    ["id", "f1"],
    ["kind", "security"],
    ["title", "t"],
    ["file", "a.ts"],
    ["line", 3],
    ["confidence", 90],
    ["lean", "change"],
    ["finding", "f"],
    ["unsure", "u"],
    ["checked", ["c"]],
    ["would_clear", "w"],
    ["suggestion", "s"],
    [
      "evidence",
      new Obj([
        ["command", "c"],
        ["files", ["a"]],
        ["patch", "p"],
        ["output", "o"],
        ["failed", true],
      ]),
    ],
    ["needs_human", false],
    [
      "verified",
      new Obj([
        ["needed", 2],
        [
          "votes",
          [
            new Obj([
              ["verdict", "holds"],
              ["why", "w"],
            ]),
          ],
        ],
      ]),
    ],
    ["settled", "fixed"],
    ["code", [line()]],
    [
      "related",
      [
        new Obj([
          ["file", "b.ts"],
          ["line", 1],
          ["why", "w"],
          ["code", [line()]],
        ]),
      ],
    ],
    [
      "also_at",
      [
        new Obj([
          ["file", "c.ts"],
          ["line", 2],
          ["code", [line()]],
        ]),
      ],
    ],
  ]);
const review = () =>
  new Obj([
    ["summary", "s"],
    ["findings", [finding()]],
  ]);
const result = (type = "failed") =>
  new Obj([
    [
      "outcome",
      new Obj([
        ["type", type],
        ...(type === "done" || type === "rebased" ? [] : [["reason", "r"] as [string, unknown]]),
      ]),
    ],
    [
      "events",
      [
        new Obj([
          ["kind", "verify"],
          ["message", "m"],
        ]),
      ],
    ],
  ]);

const out: Array<{ id: string; file: string; text?: string; hex?: string }> = [];
const add = (id: string, file: string, content: string | Uint8Array) =>
  out.push(
    typeof content === "string"
      ? { id, file, text: content }
      : { id, file, hex: Buffer.from(content).toString("hex") },
  );

/** Every object in `v`, by its path. */
const objects = function* (v: unknown, path: string): Generator<[string, Obj]> {
  if (v instanceof Obj) {
    yield [path, v];
    for (const [k, x] of v.pairs) yield* objects(x, `${path}.${k}`);
  } else if (Array.isArray(v)) for (const [i, x] of v.entries()) yield* objects(x, `${path}[${i}]`);
};
const at = (doc: unknown, path: string) =>
  [...objects(doc, "")].find(([p]) => p === path)?.[1] as Obj;

const twice = (file: string, name: string, make: () => Obj) => {
  for (const [path, obj] of objects(make(), "")) {
    for (const [i, [k, x]] of obj.pairs.entries()) {
      for (const how of ["same", "other"] as const) {
        const doc = make();
        const kept = at(doc, path).pairs[i]?.[1];
        const other = typeof x === "string" ? "zzz" : kept;
        at(doc, path).pairs.push([k, how === "same" ? kept : other]);
        add(`${name}${path}.${k} twice (${how})`, file, dump(doc));
      }
    }
    const doc = make();
    at(doc, path).pairs.push(["unknown_k", "a"], ["unknown_k", "b"]);
    add(`${name}${path}.unknown_k twice`, file, dump(doc));
  }
};

add("result", "result.json", dump(result()));
add("result done", "result.json", dump(result("done")));
add("review", "review.json", dump(review()));
twice("result.json", "result", () => result());
twice("result.json", "result done", () => result("done"));
twice("review.json", "review", review);

const settled = review();
const settledFinding = (settled.pairs[1] as [string, Array<Obj>])[1][0] as Obj;
settledFinding.pairs.splice(15, 1, [
  "settled",
  new Obj([
    ["a", 1],
    ["a", 2],
  ]),
]);
add("review settled holding a key twice", "review.json", dump(settled));
add(
  "review unknown field holding a key twice",
  "review.json",
  dump(
    new Obj([
      ...review().pairs,
      [
        "extra",
        new Obj([
          ["a", 1],
          ["a", 2],
        ]),
      ],
    ]),
  ),
);
const doneWith = (pairs: Array<[string, unknown]>) =>
  dump(
    new Obj([
      ["outcome", new Obj([["type", "done"], ...pairs])],
      ["events", []],
    ]),
  );
add("done with a reason", "result.json", doneWith([["reason", "x"]]));
add(
  "done with a reason twice",
  "result.json",
  doneWith([
    ["reason", "x"],
    ["reason", "y"],
  ]),
);
add("rebased", "result.json", dump(result("rebased")));
add("type after reason", "result.json", '{"outcome":{"reason":"r","type":"failed"},"events":[]}');
for (const n of [125, 126, 127, 128, 200, 1000]) {
  const deep = new Raw(`${"[".repeat(n)}${"]".repeat(n)}`);
  add(
    `result nesting ${n} in an ignored field`,
    "result.json",
    dump(new Obj([...result().pairs, ["deep", deep]])),
  );
  add(
    `review nesting ${n} in an ignored field`,
    "review.json",
    dump(new Obj([...review().pairs, ["deep", deep]])),
  );
}

// Numbers past what serde reads, at every place: in a value the Rust buffers (an internally
// tagged enum, an untagged one) serde reads each into a u64, i64 or f64 and refuses what none
// holds; where a field reads it, its type says; where a struct ignores it, nothing is refused.
const NUMBERS: ReadonlyArray<readonly [string, string]> = [
  ["1e400", "1e400"],
  ["-1e400", "-1e400"],
  ["400 digits", `1${"0".repeat(400)}`],
  ["-400 digits", `-1${"0".repeat(400)}`],
  ["2^64", "18446744073709551616"],
  ["1e308", "1e308"],
  ["-0", "-0"],
  ["1.5", "1.5"],
];
const numbers = (file: string, name: string, make: () => Obj) => {
  for (const [path, obj] of objects(make(), "")) {
    for (const [i, [k]] of obj.pairs.entries()) {
      for (const [label, n] of NUMBERS) {
        const doc = make();
        (at(doc, path).pairs[i] as [string, unknown])[1] = new Raw(n);
        add(`${name}${path}.${k} = ${label}`, file, dump(doc));
      }
    }
    for (const [label, n] of NUMBERS) {
      for (const [where, v] of [
        ["", new Raw(n)],
        [".x[0]", new Obj([["x", [new Raw(n)]]])],
      ] as const) {
        const doc = make();
        at(doc, path).pairs.push(["unknown_n", v]);
        add(`${name}${path}.unknown_n${where} = ${label}`, file, dump(doc));
      }
    }
  }
};
numbers("result.json", "result", () => result());
numbers("result.json", "result done", () => result("done"));
numbers("review.json", "review", review);
for (const [label, n] of NUMBERS) {
  const V0 = dump(review());
  add(
    `review settled [${label}]`,
    "review.json",
    V0.replace('"settled":"fixed"', `"settled":[${n}]`),
  );
  add(
    `review settled {a: ${label}}`,
    "review.json",
    V0.replace('"settled":"fixed"', `"settled":{"a":${n}}`),
  );
}

// The edge of a double's range as serde_json reads it, without `float_roundtrip`: its own
// arithmetic, not the correctly rounded parse, decides which tokens are out of range. Each on both
// sides of `f64::MAX`, as a decimal, an exponent and a long integer, negative too; where the Rust
// buffers a value (a tagged outcome, an untagged `settled`) and where a struct ignores it.
const MAX_DIGITS =
  "179769313486231570814527423731704356798070567525844996598917476803157260780028538760589558632766878171540458953514382464234321326889464182768467546703537516986049910576551282076245490090389328944075868508455133942304583236903222948165808559332123348274797826204144723168738177180919299881250404026184124858368";
const zeros = (n: number) => "0".repeat(n);
const EDGE: ReadonlyArray<string> = [
  "1.7976931348623156e308",
  "1.7976931348623157e308",
  "1.7976931348623158e308",
  "1.7976931348623159e308",
  "1.797693134862315e308",
  "1.79769313486231570e308",
  "1.7976931348623157E+308",
  "0.17976931348623157e309",
  "0.17976931348623158e309",
  "17976931348623156e292",
  "17976931348623157e292",
  "17976931348623158e292",
  `17976931348623156${zeros(292)}`,
  `17976931348623157${zeros(292)}`,
  `17976931348623158${zeros(292)}`,
  `17976931348623157${zeros(292)}.0`,
  `17976931348623157${zeros(291)}.9`,
  MAX_DIGITS,
  `${MAX_DIGITS.slice(0, -1)}9`,
  `${MAX_DIGITS}0`,
  "1e308",
  "1e309",
  "10e307",
  "100e307",
  "1.8e308",
  "2e308",
  "18446744073709551615e289",
  "18446744073709551616e289",
  "18446744073709551616.1e289",
  `18446744073709551616${zeros(289)}`,
  "1e2147483647",
  "1e2147483648",
  "0e2147483648",
  "0.0e99999999999",
  "1e-2147483648",
  "1e-2147483649",
  "1e-400",
  "4.9e-324",
  `0.${zeros(400)}1e700`,
  `0.${zeros(400)}1e800`,
  "0e400",
  "0.0e400",
  `1e${"9".repeat(400)}`,
  `0e${"9".repeat(400)}`,
  `1e-${"9".repeat(400)}`,
];
const EDGES = EDGE.flatMap((n) => [n, `-${n}`]);
for (const n of EDGES) {
  const label = n.length > 40 ? `${n.slice(0, 20)}..${n.slice(-6)}(${n.length})` : n;
  add(
    `edge ${label} in a tagged outcome`,
    "result.json",
    `{"outcome":{"type":"done","x":[${n}]},"events":[]}`,
  );
  add(`edge ${label} ignored`, "result.json", `{"outcome":{"type":"done"},"events":[],"x":${n}}`);
  add(
    `edge ${label} in an untagged value`,
    "review.json",
    dump(review()).replace('"settled":"fixed"', `"settled":[${n}]`),
  );
}

const R = dump(result());
const unknown = (v: string) => `${R.slice(0, -1)},"x":${v}}`;
for (const [id, text] of [
  ["bom", `\ufeff${R}`],
  ["space around", ` \n${R} \n`],
  ["trailing text", `${R}x`],
  ["two values", R + R],
  ["comment", `/*c*/${R}`],
  ["single quotes", R.replaceAll('"', "'")],
  ["trailing comma", `${R.slice(0, -1)},}`],
  ["escaped slash", R.replace('"m"', '"a\\/b"')],
  ["every escape", R.replace('"m"', '"\\b\\f\\n\\r\\t\\"\\\\"')],
  ["bad escape", R.replace('"m"', '"\\x"')],
  ["lone high surrogate", R.replace('"m"', '"\\ud800"')],
  ["lone low surrogate", R.replace('"m"', '"\\udc00"')],
  ["surrogate pair", R.replace('"m"', '"\\ud83d\\ude00"')],
  ["high surrogate then text", R.replace('"m"', '"\\ud800a"')],
  ["raw tab in a string", R.replace('"m"', '"a\tb"')],
  ["raw DEL in a string", R.replace('"m"', '"a\u007fb"')],
  ["escaped NUL in an unknown field", unknown('"\\u0000"')],
  ["True", R.replace('"m"', "True")],
  ["-0 in an unknown field", unknown("-0")],
  ["1e400 in an unknown field", unknown("1e400")],
  ["01 in an unknown field", unknown("01")],
  [".5 in an unknown field", unknown(".5")],
  ["1. in an unknown field", unknown("1.")],
  ["+1 in an unknown field", unknown("+1")],
  ["2^64 in an unknown field", unknown("18446744073709551616")],
  ["NaN in an unknown field", unknown("NaN")],
  ["empty", ""],
  ["null", "null"],
  ["an array", `[${R}]`],
  ["events null", '{"outcome":{"type":"done"},"events":null}'],
  ["events missing", '{"outcome":{"type":"done"}}'],
  ["kind a number", '{"outcome":{"type":"done"},"events":[{"kind":1,"message":"m"}]}'],
  ["unknown type", '{"outcome":{"type":"won"},"events":[]}'],
  ["type a number", '{"outcome":{"type":1},"events":[]}'],
  [
    "reason past the bound",
    `{"outcome":{"type":"failed","reason":"${"r".repeat(16_385)}"},"events":[]}`,
  ],
]) {
  add(`result ${id}`, "result.json", text as string);
}

const V = dump(review());
const f = finding();
for (const [id, from, to] of [
  ["line 3.0", '"line":3', '"line":3.0'],
  ["line -1", '"line":3', '"line":-1'],
  ["line 2^32-1", '"line":3', '"line":4294967295'],
  ["line 2^32", '"line":3', '"line":4294967296'],
  ["line 1e400", '"line":3', '"line":1e400'],
  ["confidence 255", '"confidence":90', '"confidence":255'],
  ["confidence 256", '"confidence":90', '"confidence":256'],
  ["file null", '"file":"a.ts"', '"file":null'],
  ["unsure null", '"unsure":"u"', '"unsure":null'],
  ["title null", '"title":"t"', '"title":null'],
  ["id missing", '"id":"f1",', ""],
  ["kind not a kind", '"kind":"security"', '"kind":"made-up"'],
  ["settled another word", '"settled":"fixed"', '"settled":"other"'],
  ["settled a number", '"settled":"fixed"', '"settled":5'],
  ["needs_human 1", '"needs_human":false', '"needs_human":1'],
  ["evidence null", dump(f.pairs[12]?.[1]), "null"],
  ["verified null", dump(f.pairs[14]?.[1]), "null"],
  ["hot null", '"hot":true', '"hot":null'],
  ["number null", '"number":1', '"number":null'],
  ["a line's kind not a kind", '"kind":"added"', '"kind":"x"'],
  ["verdict not a verdict", '"verdict":"holds"', '"verdict":"maybe"'],
  ["summary past the bound", '"summary":"s"', `"summary":"${"s".repeat(16_385)}"`],
] as const) {
  add(`review ${id}`, "review.json", V.replace(from, to));
}
add("review no findings", "review.json", '{"summary":"s","findings":[]}');
add("review bom", "review.json", `\ufeff${V}`);

const enc = (s: string) => new TextEncoder().encode(s);
for (const [id, b] of [
  ["an answer", enc("It holds.")],
  ["invalid UTF-8", new Uint8Array([0x61, 0xff, 0x62])],
  ["overlong UTF-8", new Uint8Array([0xc0, 0xaf])],
  ["an encoded surrogate", new Uint8Array([0xed, 0xa0, 0x80])],
  ["a BOM alone", new Uint8Array([0xef, 0xbb, 0xbf])],
  ["empty", new Uint8Array([])],
  ["space alone", enc("  \n\t ")],
  ["a NUL", new Uint8Array([0x61, 0x00, 0x62])],
  ["a four-byte character", enc("x\u{1F600}")],
] as const) {
  add(`answer ${id}`, "answer.md", b);
}

// Whitespace as the Rust's job tests an answer for it (`text.trim().is_empty()`): every code point
// in and about either set, Rust's `White_Space` and JavaScript's `trim`, alone and among spaces.
const near = [
  ...Array.from({ length: 0x22 }, (_, i) => i),
  ...Array.from({ length: 0x24 }, (_, i) => 0x7e + i),
  0x167f,
  0x1680,
  0x1681,
  0x180e,
  ...Array.from({ length: 0x13 }, (_, i) => 0x1fff + i),
  ...Array.from({ length: 0x0a }, (_, i) => 0x2027 + i),
  0x205e,
  0x205f,
  0x2060,
  0x2fff,
  0x3000,
  0x3001,
  0xfefe,
  0xfeff,
  0xff00,
];
for (const cp of near.filter((c) => c !== 0)) {
  const c = String.fromCodePoint(cp);
  const hex = cp.toString(16).padStart(4, "0");
  add(`answer U+${hex} alone`, "answer.md", enc(c));
  add(`answer U+${hex} among spaces`, "answer.md", enc(` \n${c}\t`));
}

process.stdout.write(out.map((o) => `${JSON.stringify(o)}\n`).join(""));
