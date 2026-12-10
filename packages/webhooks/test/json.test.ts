// Not in the Rust suite, which leaves JSON to serde_json: what `scan` keeps, on a small layout of
// its own. Whether it takes or refuses a body, numbers at the edge of `f64` too, is checked
// against serde_json case by case in `table.test.ts`; against `JSON.parse`, seeded, in
// `fuzz.test.ts`; what it holds of the largest bodies, in `memory.test.ts`.
import { describe, expect, it } from "vitest";
import { Layout, MAX_DEPTH, OTHER, type Slot, scan } from "../src/json.ts";
import { bytes } from "./support.ts";

const L = new Layout();
const A = L.scalar(16);
const C = L.scalar(16);
const N = L.scalar(0);
const W = L.scalar(256);
const F = L.among(["x", "y", "😀"]);
const LISTED = L.slot();
const SUM = L.slot();
const ITEM = L.scalar(0);
const ROOT = L.object({
  a: A,
  n: N,
  w: W,
  b: L.object({ c: C }),
  f: F,
  l: L.fold(L.object({ v: ITEM }), [LISTED, SUM], {
    begin: (s) => {
      s[LISTED] = true;
      s[SUM] = 0;
    },
    step: (s) => {
      const v = s[ITEM.slot];
      if (typeof v === "number") s[SUM] = (s[SUM] as number) + v;
    },
  }),
});
const read = (s: string): ReadonlyArray<Slot> | undefined => scan(bytes(s), ROOT, L.size);
const slot = (s: string, n: { readonly slot: number } | number) =>
  read(s)?.[typeof n === "number" ? n : n.slot];

describe("scan", () => {
  it("keepsOnlyWhatTheLayoutNames", () => {
    const s = read('{"a":"1","z":{"a":"no","c":"no"},"b":{"c":"2","d":3},"c":"no"}');
    expect(s?.[A.slot]).toBe("1");
    expect(s?.[C.slot]).toBe("2");
    expect(s?.length).toBe(L.size);
  });

  it("readsAsValueReads", () => {
    // Another type than the slot keeps is there, but `OTHER`; missing and `null` are `null`.
    expect(slot('{"a":true}', A)).toBe(true);
    expect(slot('{"a":false}', A)).toBe(false);
    expect(slot('{"f":true}', F)).toBe(OTHER);
    expect(slot('{"f":null}', F)).toBeNull();
    expect(slot('{"a":{}}', A)).toBe(OTHER);
    expect(slot('{"a":[]}', A)).toBe(OTHER);
    expect(slot('{"a":null}', A)).toBeNull();
    expect(slot("{}", A)).toBeNull();
    expect(slot('{"b":"s"}', C)).toBeNull();
    expect(slot('{"f":"x"}', F)).toBe(OTHER);
    expect(slot('{"f":{}}', F)).toBe(OTHER);
    expect(slot('{"l":{}}', LISTED)).toBeNull();
    // A top-level value that is no object keeps nothing.
    for (const top of ['"x"', "1", "[]", "null"])
      expect(read(top)?.every((v) => v === null)).toBe(true);
  });

  it("readsNumbersAsU64", () => {
    const n = (text: string) => slot(`{"n":${text}}`, N);
    expect(n("0")).toBe(0);
    expect(n("42")).toBe(42);
    expect(n("9007199254740991")).toBe(9007199254740991);
    for (const other of [
      "9007199254740992",
      "18446744073709551615",
      "18446744073709551616",
      "-1",
      "-0",
      "1.0",
      "1e2",
      '"1"',
    ]) {
      expect(n(other), other).toBe(OTHER);
    }
  });

  it("decodesEveryEscapeOnceAtTheEnd", () => {
    const s = (text: string) => slot(`{"w":${text}}`, W);
    expect(s('"\\"\\\\\\/\\b\\f\\n\\r\\t"')).toBe('"\\/\b\f\n\r\t');
    expect(s('"\\u0041\\u00e9\\u2603"')).toBe("Aé☃");
    expect(s('"\\ud83d\\ude00"')).toBe("😀");
    expect(s('"héllo ☃ 😀"')).toBe("héllo ☃ 😀");
    expect(s('"\\\\u0041"')).toBe("\\u0041");
  });

  // The cap is on the bytes as written: an escape counts as six.
  it("aStringPastItsCapIsOther", () => {
    expect(slot(`{"a":"${"x".repeat(16)}"}`, A)).toBe("x".repeat(16));
    expect(slot(`{"a":"${"x".repeat(17)}"}`, A)).toBe(OTHER);
    expect(slot(`{"a":"${"\\u0041".repeat(2)}xxxx"}`, A)).toBe("AAxxxx");
    expect(slot(`{"a":"${"\\u0041".repeat(3)}"}`, A)).toBe(OTHER);
    expect(slot('{"a":"é"}', L.scalar(1))).toBeNull();
    // A number slot keeps no string but the empty one.
    expect(slot('{"n":"7"}', N)).toBe(OTHER);
  });

  it("matchesKeysAndMembersAsTheyAreWritten", () => {
    expect(slot('{"\\u0061":"1"}', A)).toBe("1");
    expect(slot('{"\\u0062":{"\\u0063":"2"}}', C)).toBe("2");
    expect(slot('{"a\\u0000":"1"}', A)).toBeNull();
    expect(slot('{"aa":"1","":"2","A":"3"}', A)).toBeNull();
    // Which of its strings a list holds: bit i for string i.
    expect(slot('{"f":["a","x",1,"\\u0079",["x"],"x",null]}', F)).toBe(0b011);
    expect(slot('{"f":["\\ud83d\\ude00","😀x"]}', F)).toBe(0b100);
    expect(slot('{"f":[]}', F)).toBe(0);
  });

  it("aKeyGivenTwiceKeepsItsLast", () => {
    const s = read('{"a":"1","b":{"c":"x"},"a":"2","b":{"d":1},"f":["x"],"f":["y"]}');
    expect(s?.[A.slot]).toBe("2");
    expect(s?.[C.slot]).toBeNull();
    expect(s?.[F.slot]).toBe(0b10);
    expect(slot('{"b":{"c":"x"},"b":"s"}', C)).toBeNull();
    expect(slot('{"l":[{"v":1}],"l":{}}', LISTED)).toBeNull();
  });

  // `__proto__`, `constructor`: keys like any other, no field of a layout that names none.
  it("anInheritedNameIsNoField", () => {
    const s = read('{"__proto__":{"c":"x"},"constructor":"y","toString":"z","hasOwnProperty":{}}');
    expect(s?.every((v) => v === null)).toBe(true);
  });

  it("foldsEachItemAndBeginsAgainOnARepeatedKey", () => {
    const s = read('{"l":[{"v":1},{"v":2},3,"x",{"w":9},{"v":4,"v":5}]}');
    expect([s?.[LISTED], s?.[SUM]]).toEqual([true, 8]);
    expect(slot('{"l":[{"v":1}],"l":[{"v":2}]}', SUM)).toBe(2);
    // An item's slot starts empty for each item.
    expect(slot('{"l":[{"v":1},{}]}', SUM)).toBe(1);
  });

  it("refusesEveryControlCharacterInAString", () => {
    for (let c = 0; c < 0x20; c++) {
      const ch = String.fromCharCode(c);
      expect(read(`{"a":"x${ch}y"}`), String(c)).toBeUndefined();
      expect(read(`{"z":"x${ch}y"}`), String(c)).toBeUndefined();
      expect(read(`{"x${ch}":1}`), String(c)).toBeUndefined();
    }
    expect(slot('{"a":"x\\u001fy"}', A)).toBe("x\u001fy");
  });

  it("refusesListsAndObjectsWithoutCommas", () => {
    for (const body of [
      '{"z":[1 2]}',
      '{"f":["x" "y"]}',
      '{"l":[{} {}]}',
      '{"a":1 "n":2}',
      '{"z":[1,]}',
    ]) {
      expect(read(body), body).toBeUndefined();
    }
  });

  it("refusesPastSerdeJsonsDepth", () => {
    const nest = (n: number) => `${"[".repeat(n)}${"]".repeat(n)}`;
    expect(read(nest(MAX_DEPTH))).toBeDefined();
    expect(read(nest(MAX_DEPTH + 1))).toBeUndefined();
    expect(read(`{"l":[${"[".repeat(MAX_DEPTH - 2)}${"]".repeat(MAX_DEPTH - 2)}]}`)).toBeDefined();
    expect(
      read(`{"l":[${"[".repeat(MAX_DEPTH - 1)}${"]".repeat(MAX_DEPTH - 1)}]}`),
    ).toBeUndefined();
  });
  // Mutation pass: a character outside the BMP, written raw, read as its two UTF-16 units, an
  // odd low one too.
  it("readsRawCharactersOutsideTheBmp", () => {
    expect(slot('{"w":"😁 😀"}', W)).toBe("😁 😀");
    const odd = new Layout();
    const set = odd.among(["😁"]);
    const root = odd.object({ f: set });
    expect(scan(bytes('{"f":["😀","😁"]}'), root, odd.size)?.[set.slot]).toBe(1);
    expect(scan(bytes('{"f":["😀"]}'), root, odd.size)?.[set.slot]).toBe(0);
  });
});
