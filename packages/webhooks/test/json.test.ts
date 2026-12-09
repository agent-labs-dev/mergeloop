// Not in the Rust suite, which leaves JSON to serde_json: what `pick` keeps. Whether it takes or
// refuses a body is checked against serde_json case by case in `table.test.ts`.
import { describe, expect, it } from "vitest";
import {
  among,
  array,
  at,
  held,
  items,
  MAX_DEPTH,
  OTHER,
  object,
  pick,
  scalar,
  str,
  u64,
} from "../src/json.ts";
import { SHAPE } from "../src/payload.ts";
import { bytes } from "./support.ts";

const keep = object({
  a: scalar,
  b: object({ c: scalar }),
  l: array(scalar),
  f: among(["x", "y"]),
});

describe("pick", () => {
  it("keepsOnlyWhatTheShapeNames", () => {
    const p = pick(
      bytes('{"a":"1","z":{"a":"no"},"b":{"c":2,"d":3},"l":[1,"two",[3],{"x":1}]}'),
      keep,
    );
    expect(p).toBeDefined();
    expect(Object.keys(p ?? {}).sort()).toEqual(["a", "b", "l"]);
    expect(Object.keys(at(p, "b") as object)).toEqual(["c"]);
    expect(items(at(p, "l"))).toEqual([1, "two", OTHER, OTHER]);
  });

  it("readsAsValueReads", () => {
    const p = pick(bytes('{"a":true,"b":"s","l":{},"f":"x"}'), keep);
    // Another type than the shape's is there, but reads as nothing.
    expect(str(at(p, "a"))).toBeUndefined();
    expect(at(p, "b", "c")).toBeNull();
    expect(items(at(p, "l"))).toBeUndefined();
    expect(held(at(p, "f"))).toBeUndefined();
    expect(at(p, "missing")).toBeNull();
    expect(at(pick(bytes('{"a":null}'), keep), "a")).toBeNull();
  });

  it("readsNumbersAsU64", () => {
    const n = (text: string) => u64(at(pick(bytes(`{"a":${text}}`), keep), "a"));
    expect(n("0")).toBe(0);
    expect(n("42")).toBe(42);
    expect(n("9007199254740991")).toBe(9007199254740991);
    expect(n("9007199254740992")).toBeUndefined();
    expect(n("-1")).toBeUndefined();
    expect(n("-0")).toBeUndefined();
    expect(n("1.0")).toBeUndefined();
    expect(n("1e2")).toBeUndefined();
    expect(n('"1"')).toBeUndefined();
  });

  it("decodesEveryEscape", () => {
    const s = (text: string) => str(at(pick(bytes(`{"a":${text}}`), keep), "a"));
    expect(s('"\\"\\\\\\/\\b\\f\\n\\r\\t"')).toBe('"\\/\b\f\n\r\t');
    expect(s('"\\u0041\\u00e9\\u2603"')).toBe("Aé☃");
    expect(s('"\\ud83d\\ude00"')).toBe("😀");
    expect(s('"héllo ☃ 😀"')).toBe("héllo ☃ 😀");
    expect(s('"\\\\u0041"')).toBe("\\u0041");
  });

  it("keepsWhichStringsAListHolds", () => {
    const p = pick(bytes('{"f":["a","x",1,"\\u0079",["x"],"x"]}'), keep);
    expect([...(held(at(p, "f")) ?? [])].sort()).toEqual(["x", "y"]);
  });

  // A key given twice keeps its last value, as `serde_json::Map`.
  it("aKeyGivenTwiceKeepsItsLast", () => {
    const p = pick(bytes('{"a":"1","b":{"c":1},"a":"2","b":{"d":1}}'), keep);
    expect(at(p, "a")).toBe("2");
    expect(at(p, "b", "c")).toBeNull();
  });

  // `__proto__` is a key like any other: it neither sets a prototype nor reads as one.
  it("aProtoKeyIsAKey", () => {
    const shape = object({
      ["__proto__"]: object({ id: scalar }),
      installation: object({ id: scalar }),
    });
    const p = pick(bytes('{"__proto__":{"id":1},"installation":{"id":7}}'), shape);
    expect(u64(at(p, "installation", "id"))).toBe(7);
    expect(u64(at(p, "__proto__", "id"))).toBe(1);
    expect(at(pick(bytes("{}"), keep), "__proto__")).toBeNull();
    expect(at(pick(bytes('{"a":1}'), keep), "constructor")).toBeNull();
  });

  it("refusesPastSerdeJsonsDepth", () => {
    const nest = (n: number) => bytes(`${"[".repeat(n)}${"]".repeat(n)}`);
    expect(pick(nest(MAX_DEPTH), keep)).toEqual({});
    expect(pick(nest(MAX_DEPTH + 1), keep)).toBeUndefined();
  });

  // GitHub's cap: a 25 MB push. Nothing of its filler is made: only the fields the table reads.
  it("aDeliveryOfTwentyFiveMegabytesKeepsOnlyItsFields", () => {
    const filler = "x".repeat(1024);
    const files = Array.from({ length: 24 }, (_, i) => `"src/${i}/${filler}"`).join(",");
    const commit = `{"id":"c","message":"${filler}","added":[${files}],"removed":[],"modified":[".mergeloop/mergeloop.yml"]}`;
    const n = Math.floor((25 * 1024 * 1024 - 300) / (commit.length + 1));
    const body = bytes(
      `{"ref":"refs/heads/main","installation":{"id":7},"repository":{"id":42,"full_name":"o/r","default_branch":"main"},"commits":[${Array(n).fill(commit).join(",")}]}`,
    );
    expect(body.length).toBeGreaterThan(24 * 1024 * 1024);
    expect(body.length).toBeLessThanOrEqual(25 * 1024 * 1024);
    const p = pick(body, SHAPE);
    expect(Object.keys(p ?? {}).sort()).toEqual(["commits", "installation", "ref", "repository"]);
    const commits = items(at(p, "commits")) ?? [];
    expect(commits.length).toBe(n);
    // Each commit is three small sets: none of its 25 KB of text is kept.
    expect([...(held(at(commits[0] ?? null, "modified")) ?? [])]).toEqual([
      ".mergeloop/mergeloop.yml",
    ]);
    expect(held(at(commits[0] ?? null, "added"))?.size).toBe(0);
  });
  // Mutation pass: each below killed a survivor.
  it("refusesEveryControlCharacterInAString", () => {
    for (let c = 0; c < 0x20; c++) {
      const body = bytes(`{"a":"x${String.fromCharCode(c)}y"}`);
      expect(pick(body, keep), String(c)).toBeUndefined();
      expect(pick(body, object({})), String(c)).toBeUndefined();
    }
    expect(pick(bytes('{"a":"x\\u001fy"}'), keep)).toBeDefined();
  });

  it("refusesAListWithoutCommas", () => {
    expect(pick(bytes('{"l":[1 2]}'), keep)).toBeUndefined();
    expect(pick(bytes('{"z":[1 2]}'), keep)).toBeUndefined();
    expect(pick(bytes('{"f":["x" "y"]}'), keep)).toBeUndefined();
  });

  // A key named as an inherited property of an object is no field of the shape.
  it("anInheritedNameIsNoField", () => {
    const p = pick(bytes('{"constructor":1,"toString":"x","hasOwnProperty":{}}'), SHAPE);
    expect(Object.keys(p ?? {})).toEqual([]);
    expect(at(pick(bytes("[]"), keep), "constructor")).toBeNull();
    expect(at(pick(bytes('"x"'), keep), "toString")).toBeNull();
  });
});
